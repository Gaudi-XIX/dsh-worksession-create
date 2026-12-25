// 同包独立的 DSBot 身份行：由 cordis.patch.yml 的 `dsh-worksession-create/dsbot` 行装载。
// 宿主插件页可单独开关这一行；关掉时核心不自动挂载身份服务，只走显式 session id 的通用路径。
import { installDsbotIdentity } from './index'

export const name = 'dsh-worksession-create/dsbot'

export function apply(ctx: unknown): void {
  installDsbotIdentity(ctx as never)
}
