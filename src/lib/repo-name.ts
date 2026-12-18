/**
 * GitHub 仓库全名（owner/name）校验与路径编码（P2-2）。
 *
 * 为什么单独抽成纯函数：`/api/repos` 路由、`/api/history` 参数校验与
 * `fetchRepoDetail` 构造上游 URL 都要用同一套规则。此前路由只用宽松正则
 * `[A-Za-z0-9_.-]+`，会放行 `.` / `..` 这类段，既可能构造出怪异的上游路径，
 * 也让后续编码容易被遗漏。统一后各入口口径一致，且可被单测直接覆盖。
 */

/** GitHub 用户名（owner）最大长度 */
export const MAX_OWNER_LENGTH = 39;
/** GitHub 仓库名（name）最大长度 */
export const MAX_REPO_NAME_LENGTH = 100;

/**
 * owner 段规则：按 GitHub 用户名收紧为首尾 ASCII 字母/数字，中间只允许字母数字与连字符。
 *
 * 用户名不允许点、下划线，也不允许首尾连字符；这与仓库名的宽松规则刻意区分，
 * 避免把 `-owner`、`owner_` 这类无法注册的用户名当成合法路径放行。
 */
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/**
 * name 段规则：GitHub 允许仓库名由 ASCII 字母、数字、下划线、点和连字符任意组成，
 * 包括以点或连字符开头的仓库（例如 `github/.github`、`owner/-repo`、`owner/repo-`）。
 *
 * 唯一必须显式排除的是 `.` 与 `..`：它们虽然满足字符集，却是相对路径段，
 * 拼进 URL 会产生路径穿越/规范化歧义，因此在 parseRepoFullName 中单独拒绝。
 */
const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** 非法的仓库全名错误；调用方据此在触达缓存/上游前直接失败 */
export class InvalidRepoFullNameError extends Error {
  constructor(fullName: string) {
    super(`非法仓库全名：${fullName}`);
    this.name = 'InvalidRepoFullNameError';
  }
}

/** 拆分后的仓库全名两段 */
export interface RepoFullNameParts {
  owner: string;
  name: string;
}

/**
 * 解析并校验 `owner/name` 仓库全名；非法时返回 null。
 *
 * 校验内容：恰好两段、非空、owner 符合 GitHub 用户名规则、name 符合宽松仓库名字符集
 * 且不是 `.` / `..`、owner ≤ 39 且 name ≤ 100。
 * 长度上限按 GitHub 规则收紧，避免超长输入进入数据库查询或上游 URL。
 */
export function parseRepoFullName(fullName: string): RepoFullNameParts | null {
  if (typeof fullName !== 'string') return null;
  const parts = fullName.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name) return null;
  if (owner.length > MAX_OWNER_LENGTH || name.length > MAX_REPO_NAME_LENGTH) return null;
  if (!OWNER_PATTERN.test(owner)) return null;
  if (!REPO_NAME_PATTERN.test(name)) return null;
  // `.` 与 `..` 是相对路径段，必须在字符集校验后显式拒绝
  if (name === '.' || name === '..') return null;
  return { owner, name };
}

/** 判断字符串是否是合法的 `owner/name` 仓库全名 */
export function isValidRepoFullName(fullName: string): boolean {
  return parseRepoFullName(fullName) !== null;
}

/**
 * 把合法的 `owner/name` 编码成适合拼接上游 URL 的路径段。
 *
 * 每段分别执行 `encodeURIComponent`，绝不允许完整字符串直接拼进 URL；
 * 非法全名返回 null，调用方据此在发请求前拒绝。
 */
export function encodeRepoFullNamePath(fullName: string): string | null {
  const parsed = parseRepoFullName(fullName);
  if (!parsed) return null;
  return `${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.name)}`;
}
