/** CLI 的「可预期失败」：由 main 统一转成一行 stderr + 退出码，不打印堆栈。 */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = 'CliError';
  }
}
