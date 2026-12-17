import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BudgetExceeded } from './provider.js';
import type { Config, Task } from './schema.js';
import type { TraceContext, TraceStore } from './trace.js';

const Artifact = z.object({
  tree: z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/),
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/)
    .nullable(),
});
type Artifact = z.infer<typeof Artifact>;
const Check = z.object({
  id: z.string(),
  kind: z.enum(['required', 'acceptance', 'artifact', 'model']),
  label: z.string(),
  status: z.enum(['unknown', 'pass', 'fail', 'skipped', 'interrupted']),
  exitCode: z.number().int().optional(),
  detail: z.string().optional(),
});
type Check = z.infer<typeof Check>;
const Receipt = z.object({
  schemaVersion: z.literal(1),
  receiptId: z.string().uuid(),
  scope: z.enum(['attempt', 'integration']),
  attemptRef: z.string(),
  configurationHash: z.string(),
  outcome: z.enum(['incomplete', 'pass', 'fail', 'interrupted']),
  checks: z.array(Check),
  artifact: Artifact.nullable(),
  reason: z.string().nullable(),
});
type Receipt = z.infer<typeof Receipt>;
const CommitLink = z.object({
  receiptId: z.string().uuid(),
  artifact: Artifact.extend({ commit: Artifact.shape.commit.unwrap() }),
});
const detail = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 1000);

export class FailedCheck extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

export class VerificationReceipt {
  readonly id = randomUUID();
  readonly data: Receipt;
  constructor(
    readonly trace: TraceStore,
    readonly context: TraceContext,
    scope: Receipt['scope'],
    attemptRef: string,
    task: Task,
    config: Config,
    artifact?: Artifact,
  ) {
    const steps: Omit<Check, 'status'>[] = [
      ...config.verificationCommands.map((argv, index) => ({
        id: `required:${index + 1}`,
        kind: 'required' as const,
        label: argv.join(' '),
      })),
      ...task.acceptance.map((criterion) => ({
        id: `acceptance:${criterion.id}`,
        kind: 'acceptance' as const,
        label: criterion.description,
      })),
      {
        id: 'artifact',
        kind: 'artifact',
        label:
          scope === 'attempt' ? 'Pin candidate tree' : 'Check merge artifact',
      },
      ...(scope === 'attempt'
        ? [
            {
              id: 'model',
              kind: 'model' as const,
              label: config.models.verifier,
            },
          ]
        : []),
    ];
    this.data = {
      schemaVersion: 1,
      receiptId: this.id,
      scope,
      attemptRef,
      configurationHash: createHash('sha256')
        .update(
          JSON.stringify({
            scope,
            required: config.verificationCommands,
            acceptance: task.acceptance,
            verifier:
              scope === 'attempt'
                ? {
                    model: config.models.verifier,
                    provider: config.roleProviders.verifier ?? config.provider,
                  }
                : null,
          }),
        )
        .digest('hex'),
      outcome: 'incomplete',
      checks: steps.map((step) => ({ ...step, status: 'unknown' })),
      artifact: artifact ?? null,
      reason: null,
    };
    this.persist();
  }
  async check<T>(id: string, run: () => T | Promise<T>): Promise<T> {
    const step = this.data.checks.find((entry) => entry.id === id);
    if (!step || step.status !== 'unknown')
      throw new Error(`Unexpected verification step: ${id}`);
    try {
      const result = await run();
      step.status = 'pass';
      return result;
    } catch (error) {
      step.status = error instanceof BudgetExceeded ? 'interrupted' : 'fail';
      if (error instanceof FailedCheck) step.exitCode = error.exitCode;
      step.detail = detail(error);
      throw error;
    }
  }
  pin(tree: string) {
    this.data.artifact = Artifact.parse({ tree, commit: null });
  }
  pass() {
    if (
      !this.data.artifact ||
      this.data.checks.some((step) => step.status !== 'pass')
    )
      throw new Error('Cannot pass an incomplete verification receipt');
    this.data.outcome = 'pass';
    this.persist();
  }
  fail(error: unknown) {
    this.data.outcome =
      error instanceof BudgetExceeded ? 'interrupted' : 'fail';
    this.data.reason = detail(error);
    // Explicitly mark work that this invocation did not reach. If the
    // process died before recording an outcome, the start snapshot instead
    // stays unknown; do not present absence of a receipt as a skipped check.
    for (const step of this.data.checks)
      if (step.status === 'unknown') step.status = 'skipped';
    this.persist();
  }
  private persist() {
    this.trace.record(
      'verification_receipt',
      Receipt.parse(this.data),
      this.context,
    );
  }
}

export function linkVerification(
  trace: TraceStore,
  context: TraceContext,
  receiptId: string,
  tree: string,
  commit: string,
) {
  trace.record(
    'verification_commit',
    CommitLink.parse({ receiptId, artifact: { tree, commit } }),
    context,
  );
}

export function readReceipts(trace: TraceStore, taskId: string) {
  const receipts = new Map<
    string,
    Receipt & {
      runId: string;
      recordedAt: string;
      workerEvent: string | null;
    }
  >();
  for (const event of trace.verificationEvents(taskId)) {
    const row: unknown = JSON.parse(event.payload);
    const copied = z
      .object({
        sourceEvent: z.string().uuid(),
        worker: z.string(),
        payload: z.unknown(),
      })
      .safeParse(row);
    const body = copied.success ? copied.data.payload : row;
    if (event.kind === 'verification_commit') {
      const { receiptId, artifact } = CommitLink.parse(body);
      const receipt = receipts.get(receiptId);
      if (
        !receipt ||
        receipt.outcome !== 'pass' ||
        receipt.artifact?.tree !== artifact.tree
      )
        throw new Error('Verification commit does not match a passing receipt');
      receipt.artifact = artifact;
    } else {
      const receipt = Receipt.parse(body);
      receipts.set(receipt.receiptId, {
        ...receipt,
        runId: copied.success ? copied.data.worker : event.runId,
        recordedAt: event.time,
        workerEvent: copied.success ? copied.data.sourceEvent : null,
      });
    }
  }
  return { schemaVersion: 1, taskId, receipts: [...receipts.values()] };
}
