import { type FastifyInstance } from "fastify";
export interface RunnerOptions {
    workspaceDir?: string;
    port?: number;
    host?: string;
}
export declare function createRunnerApp(options?: RunnerOptions): FastifyInstance;
//# sourceMappingURL=index.d.ts.map