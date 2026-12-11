import { Service, type Context } from '@deepseek-ai/cordis';
import { TeamConfigRemote } from './remote.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        teamConfig: AgentTeamConfig;
    }
}
export default class AgentTeamConfig extends TeamConfigRemote {
    static inject: string[];
    private store;
    private live;
    private runtime;
    constructor(ctx: Context);
    protected [Service.init](): Promise<void>;
    /** Native scoped catalog; an unbound template looks up skills without a project directory. */
    private listSkills;
}
