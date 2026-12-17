import { assertMetadata } from './metadata.js';
import { createHash } from 'node:crypto';
import { MockProvider, ResponseSchema, BudgetExceeded } from './provider.js';
import Database from 'better-sqlite3';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { redact } from './redact.js';
import { allTasks } from './schema.js';
import type { Memory } from './memory.js';
import type { LLMProvider, Request, Response, Role } from './provider.js';
import { ToolRunner, type CommandResult } from './tools.js';
import type { ToolCall, Config } from './schema.js';
export type TraceContext = { runId: string; taskId: string | null };
const EventSchema = z.object({
  id: z.string(),
  time: z.string(),
  runId: z.string(),
  taskId: z.string().nullable(),
  kind: z.string(),
  payload: z.string(),
});
export type Event = z.infer<typeof EventSchema>;
export const TracePageOptions = z.object({
  after: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});
const ReceiptSchema = z.object({
  fingerprint: z.string().optional(),
  response: ResponseSchema,
  position: z.number().optional(),
});
// JSON values cannot be SQLite blobs. Reserve X'' for unreadable legacy
// payloads so they still fail closed on replay, without breaking other runs.
const replayKey =
  "CASE WHEN json_valid(payload) THEN json_extract(payload, '$.key') ELSE X'' END";
export class TraceStore {
  readonly db: Database.Database;
  constructor(readonly dir: string) {
    for (const name of [
      'traces.sqlite',
      'traces.sqlite-wal',
      'traces.sqlite-shm',
      'traces.sqlite-journal',
      'traces.jsonl',
    ])
      assertMetadata(join(dir, name));
    this.db = new Database(join(dir, 'traces.sqlite'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, time TEXT NOT NULL, runId TEXT NOT NULL,
        taskId TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_task ON events(taskId);
      CREATE INDEX IF NOT EXISTS events_replay
        ON events(runId, taskId, ${replayKey}) WHERE kind='llm';
      CREATE INDEX IF NOT EXISTS events_failures
        ON events(runId) WHERE kind='llm_error';
      CREATE INDEX IF NOT EXISTS events_worker_billing
        ON events(taskId) WHERE kind IN ('llm','llm_error');
      CREATE INDEX IF NOT EXISTS events_verification_task
        ON events(taskId) WHERE kind IN ('verification_receipt','verification_commit');
      CREATE TABLE IF NOT EXISTS worker_trace_cursors (
        runId TEXT NOT NULL, taskId TEXT NOT NULL, workerRef TEXT NOT NULL,
        sourceEvent TEXT NOT NULL, PRIMARY KEY (runId,taskId,workerRef)
      );
    `);
  }
  private makeEvent(kind: string, payload: unknown, context: TraceContext) {
    return EventSchema.parse({
      id: randomUUID(),
      time: new Date().toISOString(),
      ...context,
      kind,
      payload: redact(JSON.stringify(payload)),
    });
  }
  private append(event: Event) {
    assertMetadata(join(this.dir, 'traces.jsonl'));
    appendFileSync(
      join(this.dir, 'traces.jsonl'),
      JSON.stringify(event) + '\n',
      { mode: 0o600 },
    );
  }
  record(kind: string, payload: unknown, context: TraceContext) {
    const event = this.makeEvent(kind, payload, context);
    this.db
      .prepare(
        'INSERT INTO events VALUES (@id,@time,@runId,@taskId,@kind,@payload)',
      )
      .run(event);
    this.append(event);
    return event.id;
  }
  events(taskId?: string): Event[] {
    const rows = taskId
      ? this.db
          .prepare('SELECT * FROM events WHERE taskId=? ORDER BY rowid')
          .all(taskId)
      : this.db.prepare('SELECT * FROM events ORDER BY rowid').all();
    return z.array(EventSchema).parse(rows);
  }
  page(taskId: string, options: z.input<typeof TracePageOptions>) {
    const { after, limit } = TracePageOptions.parse(options);
    const cursor = after
      ? this.db
          .prepare('SELECT rowid FROM events WHERE id=? AND taskId=?')
          .pluck()
          .safeIntegers()
          .get(after, taskId)
      : 0;
    if (cursor === undefined)
      throw new Error('Trace cursor does not exist for this task');
    // Translate the stable event ID to rowid in SQL; do not expose a
    // rowid as an on-disk cursor because it can change after VACUUM.
    const events = z
      .array(EventSchema)
      .parse(
        this.db
          .prepare(
            'SELECT * FROM events WHERE taskId=? AND rowid>? ORDER BY rowid LIMIT ?',
          )
          .all(taskId, cursor, limit + 1),
      );
    const hasMore = events.length > limit;
    if (hasMore) events.pop();
    return {
      schemaVersion: 1,
      taskId,
      events,
      nextCursor: events.at(-1)?.id ?? after ?? null,
      hasMore,
    };
  }
  replay(context: TraceContext, key: string): Event | undefined {
    // IS compares nullable planner task IDs exactly. Keep the first receipt,
    // even if later duplicates have a different fingerprint. SQLite would
    // otherwise favor scanning events_task in rowid order for a missing key.
    const row = this.db
      .prepare(
        `
        SELECT * FROM events INDEXED BY events_replay
          WHERE kind='llm' AND runId=? AND taskId IS ?
          AND ${replayKey} IN (?, X'') ORDER BY rowid LIMIT 1
      `,
      )
      .get(context.runId, context.taskId, key);
    return row === undefined ? undefined : EventSchema.parse(row);
  }
  *failures(runId: string): Iterable<Event> {
    const rows = this.db
      .prepare(
        "SELECT * FROM events WHERE kind='llm_error' AND runId=? ORDER BY rowid",
      )
      .iterate(runId);
    for (const row of rows) yield EventSchema.parse(row);
  }
  *verificationEvents(taskId: string): Iterable<Event> {
    const rows = this.db
      .prepare(
        "SELECT * FROM events INDEXED BY events_verification_task WHERE taskId=? AND kind IN ('verification_receipt','verification_commit') ORDER BY rowid",
      )
      .iterate(taskId);
    for (const row of rows) yield EventSchema.parse(row);
  }
  *billingEvents(taskId: string): Iterable<Event> {
    const rows = this.db
      .prepare(
        "SELECT * FROM events INDEXED BY events_worker_billing WHERE taskId=? AND kind IN ('llm','llm_error') ORDER BY rowid",
      )
      .iterate(taskId);
    for (const row of rows) yield EventSchema.parse(row);
  }
  copyWorkerEvents(
    child: TraceStore,
    runId: string,
    taskId: string,
    workerRef: string,
  ) {
    if (child.dir === this.dir)
      throw new Error('Cannot copy a trace ledger into itself');
    const scope = { runId, taskId, workerRef };
    const cursor = this.db
      .prepare(
        'SELECT sourceEvent FROM worker_trace_cursors WHERE runId=@runId AND taskId=@taskId AND workerRef=@workerRef',
      )
      .pluck()
      .get(scope);
    const advance = this.db.prepare(`
      INSERT INTO worker_trace_cursors VALUES (@runId,@taskId,@workerRef,@sourceEvent)
      ON CONFLICT(runId,taskId,workerRef) DO UPDATE SET sourceEvent=excluded.sourceEvent
    `);
    let after: string | undefined;
    if (cursor !== undefined) after = z.string().parse(cursor);
    else {
      // An older release may have already mirrored a prefix before an
      // interruption. Read only IDs and validate the prefix before adoption.
      const legacy = new Set(
        this.db
          .prepare(
            `
        SELECT json_extract(payload, '$.sourceEvent') FROM events
        WHERE taskId=? AND runId=? AND CASE WHEN json_valid(payload)
          THEN json_type(payload, '$.sourceEvent')='text' ELSE 0 END
      `,
          )
          .pluck()
          .all(taskId, runId),
      );
      if (legacy.size) {
        let gap = false;
        for (const value of child.db
          .prepare('SELECT id FROM events WHERE taskId=? ORDER BY rowid')
          .pluck()
          .iterate(taskId)) {
          const id = z.string().parse(value);
          if (!legacy.has(id)) gap = true;
          else if (gap)
            throw new Error(
              'Legacy worker trace has a gap; cannot adopt its cursor',
            );
          else after = id;
        }
        if (after) advance.run({ ...scope, sourceEvent: after });
      }
    }
    const start = after
      ? child.db
          .prepare('SELECT rowid FROM events WHERE id=? AND taskId=?')
          .pluck()
          .safeIntegers()
          .get(after, taskId)
      : 0;
    if (start === undefined)
      throw new Error(
        'Worker trace cursor is missing from its original ledger',
      );
    const insert = this.db.prepare(
      'INSERT INTO events VALUES (@id,@time,@runId,@taskId,@kind,@payload)',
    );
    const persist = this.db.transaction((event: Event, sourceEvent: string) => {
      insert.run(event);
      advance.run({ ...scope, sourceEvent });
    });
    let imported = 0;
    for (const row of child.db
      .prepare('SELECT * FROM events WHERE taskId=? AND rowid>? ORDER BY rowid')
      .iterate(taskId, start)) {
      const source = EventSchema.parse(row);
      const event = this.makeEvent(
        source.kind,
        {
          sourceEvent: source.id,
          worker: source.runId,
          payload: JSON.parse(source.payload),
        },
        scope,
      );
      // SQLite is authoritative. Commit event and cursor together; like
      // record(), the JSONL mirror can lag if the process dies after commit.
      persist(event, source.id);
      this.append(event);
      imported++;
    }
    return imported;
  }
  timeline(): Event[] {
    const rows = this.db
      .prepare('SELECT * FROM events ORDER BY rowid DESC LIMIT 200')
      .all();
    return z.array(EventSchema).parse(rows).reverse();
  }
  close() {
    this.db.close();
  }
}
export class TracedProvider implements LLMProvider {
  constructor(
    readonly inner: LLMProvider,
    readonly trace: TraceStore,
    readonly context: () => TraceContext,
  ) {}
  get mock() {
    return this.inner.mock ?? false;
  }
  billingFor(role: Role) {
    return this.inner.billingFor?.(role) ?? 'api';
  }
  private identity(request: Request) {
    const key =
      request.callId ??
      createHash('sha256')
        .update(
          JSON.stringify({
            role: request.role,
            model: request.model,
            messages: request.messages,
          }),
        )
        .digest('hex');
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          role: request.role,
          model: request.model,
          input:
            request.artifactHash ??
            request.canonicalMessages ??
            request.messages,
        }),
      )
      .digest('hex');
    return { key, fingerprint };
  }
  recover(request: Request): Response | undefined {
    const context = this.context(),
      { key, fingerprint } = this.identity(request);
    const cached = this.trace.replay(context, key);
    if (cached) {
      const data = ReceiptSchema.parse(JSON.parse(cached.payload));
      if (data.fingerprint !== fingerprint)
        throw new Error(
          'Recorded model response does not match current request or artifact',
        );
      if (this.inner instanceof MockProvider && data.position !== undefined)
        this.inner.position = data.position;
      this.trace.record('llm_recovered', { key }, context);
      return data.response;
    }
    return undefined;
  }
  async complete(request: Request): Promise<Response> {
    const recovered = this.recover(request);
    if (recovered) return recovered;
    const { key, fingerprint } = this.identity(request);
    const started = Date.now();
    try {
      const response = await this.inner.complete(request);
      this.trace.record(
        'llm',
        {
          key,
          fingerprint,
          ...(this.inner instanceof MockProvider
            ? { position: this.inner.position }
            : {}),
          role: request.role,
          model: request.model,
          messages: request.messages,
          maxOutputTokens: request.maxOutputTokens,
          promptStats: request.promptStats ?? {
            originalBytes: Buffer.byteLength(JSON.stringify(request.messages)),
            sentBytes: Buffer.byteLength(JSON.stringify(request.messages)),
            omittedMessages: 0,
          },
          response,
          durationMs: Date.now() - started,
        },
        this.context(),
      );
      return response;
    } catch (error) {
      const id = this.trace.record(
        'llm_error',
        {
          role: request.role,
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof BudgetExceeded && error.usage
            ? { usage: error.usage, key, fingerprint }
            : {}),
        },
        this.context(),
      );
      if (error instanceof BudgetExceeded && error.usage) error.receiptId = id;
      throw error;
    }
  }
}
export class TracedTools extends ToolRunner {
  constructor(
    root: string,
    config: Config,
    readonly trace: TraceStore,
    readonly context: () => TraceContext,
  ) {
    super(root, config);
  }
  override async run(call: ToolCall, signal?: AbortSignal): Promise<string> {
    try {
      const result = await super.run(call, signal);
      this.trace.record('tool', { call, result }, this.context());
      return result;
    } catch (error) {
      this.trace.record(
        'tool_error',
        {
          call,
          message: error instanceof Error ? error.message : String(error),
        },
        this.context(),
      );
      throw error;
    }
  }
  override async command(
    argv: string[],
    signal?: AbortSignal,
  ): Promise<CommandResult> {
    const result = await super.command(argv, signal);
    this.trace.record('command', { argv, result }, this.context());
    return result;
  }
}
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
export function report(memory: Memory, trace: TraceStore) {
  const { plan, checkpoint: cp } = memory.snapshot();
  if (!plan) throw new Error('No Relay plan to report');
  const tasks = allTasks(plan),
    done = tasks.filter((t) => t.status === 'done').length;
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Relay report</title><style>body{font:16px system-ui;max-width:1000px;margin:40px auto;padding:0 20px;background:#101827;color:#e5edf7}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:10px;border-bottom:1px solid #475569}pre{white-space:pre-wrap;overflow-wrap:anywhere}details{margin:12px 0}</style><h1>${escape(plan.objective)}</h1><p>${Math.round((done / tasks.length) * 100)}% complete · ${done}/${tasks.length} tasks · ${cp?.usage.tokens ?? 0} tokens · estimated API spend $${(cp?.usage.cost ?? 0).toFixed(4)}</p><p>${escape(cp?.stopReason ?? 'Running')}</p><h2>Tasks and failures</h2><table><tr><th>Task</th><th>Status</th><th>Attempts</th><th>Latest note</th></tr>${tasks.map((t) => `<tr><td>${escape(t.id + ': ' + t.title)}</td><td>${escape(t.status)}</td><td>${t.attempts}</td><td>${escape(t.notes.at(-1) ?? '')}</td></tr>`).join('')}</table><h2>Timeline (last 200 events)</h2>${trace
    .timeline()
    .map(
      (e) =>
        `<details><summary>${escape(`${e.time} ${e.taskId ?? '-'} ${e.kind}`)}</summary><pre>${escape(e.payload)}</pre></details>`,
    )
    .join('')}</html>`;
  memory.write('report.html', html);
}
