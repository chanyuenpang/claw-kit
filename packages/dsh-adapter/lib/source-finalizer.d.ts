import type { ModelSelectionAgent } from "./model-selection.js";
import { type RoleSelection } from "../lib/role-preferences.js";
export type SourceDispatch = {
    schemaVersion?: number;
    dispatchId?: string;
    sourceSessionKey?: string;
    sourcePlan?: string;
    projectRoot?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
};
type Actor = {
    id: string;
    session?: {
        header?: {
            parentSession?: string;
        };
    };
};
/** DSH owns members; Core owns ordinary plans; this adapter owns only delivery FIFO. */
export declare function createSourceFinalizerDispatcher(input: {
    getService(name: string): unknown;
    selectModel(agent: ModelSelectionAgent, task: SourceDispatch): Promise<RoleSelection | undefined>;
}): {
    (agent: Actor, workdir: string, task: SourceDispatch): Promise<Record<string, unknown>>;
    templateForCreate(actor: Actor, workdir: string): Promise<string | undefined> | undefined;
    observe(actor: Actor, workdir: string, operation: string, args: Record<string, unknown>, output?: Record<string, unknown>): Promise<Record<string, unknown> | undefined> | undefined;
    recover(actor: Actor, workdir: string): Promise<Record<string, unknown> | undefined>;
    dispose(): void;
};
export {};
