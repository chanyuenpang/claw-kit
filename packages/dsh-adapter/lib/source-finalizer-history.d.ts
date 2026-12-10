export declare const samePath: (a: string, b: string) => boolean;
export type FinalizerHistory = {
    session: {
        id: string;
        parentSession?: string;
        cwd?: string;
    };
    inheritedEventCount: number;
    events: Array<{
        seq: number;
        type: string;
        data?: unknown;
    }>;
};
type EvidenceTarget = {
    runId: string;
    parentId: string;
    workdir: string;
    projectRoot: string;
    messageId: string;
    sourceSessionKey: string;
    sourcePlan: string;
    templatePath?: string;
    auxiliaryPlanPath?: string;
};
/** Recover a past Core commit, not a claim or a completion inferred from the worker's prose/idle state. */
export declare function recoverFinalizerRoot(snapshot: FinalizerHistory, target: EvidenceTarget): string | undefined;
export {};
