// 本仓测试用的最小 cordis 替身：真包 @deepseek-ai/cordis 由 DSH 宿主加载插件时提供，磁盘上不存在。
// 只实现本仓需要的两点：`Service` 在构造时把自己注册到 ctx（`super(ctx, name)`），
// 以及一个可 dispose 的假上下文（见 test/adapter-plugin.test.ts）。
export type ServiceContext = {
  __provide?: (serviceName: string, value: unknown) => void
}

export class Service {
  readonly ctx: ServiceContext
  readonly name: string

  constructor(ctx: ServiceContext, name: string) {
    this.ctx = ctx
    this.name = name
    ctx?.__provide?.(name, this)
  }
}
