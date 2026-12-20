/**
 * 敏感命令目标目录解析。
 *
 * 目的：在敏感命令（如 `rm -rf ./build`）的二次确认里，让用户可以针对
 * 「某条命令 + 某个目录」一次性授权，之后同一条命令在该目录（含子目录）下
 * 执行时不再重复询问。
 *
 * 安全原则（宁可少授权，也不过度授权）：
 * 1. 只有能静态解析出明确路径的命令才参与授权；含通配符、变量、命令替换、
 *    重定向残留的目标一律跳过，避免把 `rm -rf *` 解析成过宽的目录。
 * 2. 文件系统根目录、用户家目录及其上级目录不允许作为授权目录。
 * 3. 远程 SSH 工作目录无法静态解析出本地绝对路径，直接跳过。
 */

import os from 'node:os';
import path from 'node:path';
import type {SensitiveCommandDirectoryGrant} from '../config/permissionsConfig.js';

/** 单条命令的目标目录解析结果 */
export interface SensitiveCommandTargetAnalysis {
	/** 归一化后的命令工具标识（小写），无法识别时为空字符串 */
	tool: string;
	/** 解析出的目标绝对路径（已归一化并去重） */
	directories: string[];
	/**
	 * 是否可将本次目标目录写入长期授权。
	 *
	 * 只有「整条命令完全由同一个可识别的删除型工具构成」时才为 true；
	 * 混入其它命令（`cd x && rm -rf y`、`rm a && git push --force`）时为 false，
	 * 避免一次授权顺带放行别的敏感操作。
	 */
	grantEligible: boolean;
}

/** 命令名 → 内部工具标识；同义命令共用一套授权（如 del / erase） */
const TARGET_TOOL_ALIASES: Record<string, string> = {
	rm: 'rm',
	rmdir: 'rmdir',
	rd: 'rmdir',
	unlink: 'unlink',
	del: 'del',
	erase: 'del',
	'remove-item': 'remove-item',
	ri: 'remove-item',
	dd: 'dd',
};

/** 允许出现在真实命令之前的包装命令（如 `sudo -u root rm -rf x`） */
const PREFIX_COMMANDS = new Set([
	'sudo',
	'doas',
	'env',
	'time',
	'nohup',
	'exec',
	'command',
	'builtin',
	'nice',
]);

/** 需要解析目标目录的工具；其余工具一律不参与目录授权 */
const TARGET_TOOLS = new Set([
	'rm',
	'rmdir',
	'unlink',
	'del',
	'remove-item',
	'dd',
	'git clean',
]);

/** 独立的重定向 token，例如 `>`、`>>`、`2>`、`&>` */
const REDIRECTION_TOKEN = /^(?:\d*>{1,2}|<{1,2}|&>|>&)$/;

/** 与路径粘连的重定向 token，例如 `>out.log`、`2>&1` */
const INLINE_REDIRECTION = /^\d*(?:>{1,2}|<{1,2}).+/;

/** 无法静态求值的写法：变量、命令替换、通配符、花括号展开、重定向残留 */
const DYNAMIC_TARGET = /\$|`|%|[*?[\]{}<>]/;

/**
 * 把多段命令拆成独立命令段（支持 ; && || | & 与换行）。
 *
 * 引号内的分隔符不会被拆分，避免把 `rm -rf "a;b"` 误拆成两条命令。
 */
function splitCommandSegments(command: string): string[] {
	const segments: string[] = [];
	let buffer = '';
	let quote: '"' | "'" | null = null;

	for (let index = 0; index < command.length; index += 1) {
		const char = command[index]!;

		if (quote) {
			buffer += char;
			if (char === quote) {
				quote = null;
			}
			continue;
		}

		if (char === '"' || char === "'") {
			quote = char;
			buffer += char;
			continue;
		}

		const next = command[index + 1];
		const isDoubleOperator =
			(char === '&' && next === '&') || (char === '|' && next === '|');

		if (isDoubleOperator) {
			segments.push(buffer);
			buffer = '';
			index += 1; // 跳过第二个操作符
			continue;
		}

		if (char === ';' || char === '\n' || char === '|' || char === '&') {
			segments.push(buffer);
			buffer = '';
			continue;
		}

		buffer += char;
	}

	segments.push(buffer);

	return segments.map(segment => segment.trim()).filter(Boolean);
}

/**
 * 把一条命令段拆成 token，保留引号内的空格。
 */
function tokenizeCommand(segment: string): string[] {
	const tokens: string[] = [];
	let current = '';
	let quote: '"' | "'" | null = null;
	let started = false;

	for (const char of segment) {
		if (quote) {
			if (char === quote) {
				quote = null;
			} else {
				current += char;
			}
			continue;
		}

		if (char === '"' || char === "'") {
			quote = char;
			started = true;
			continue;
		}

		if (/\s/.test(char)) {
			if (started) {
				tokens.push(current);
				current = '';
				started = false;
			}
			continue;
		}

		current += char;
		started = true;
	}

	if (started) {
		tokens.push(current);
	}

	return tokens;
}

/**
 * 去掉重定向及其目标，避免把 `/dev/null`、`out.log` 误当成操作目标。
 */
function stripRedirections(tokens: string[]): string[] {
	const results: string[] = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;

		if (REDIRECTION_TOKEN.test(token)) {
			index += 1; // 跳过重定向目标
			continue;
		}

		if (INLINE_REDIRECTION.test(token)) {
			continue;
		}

		results.push(token);
	}

	return results;
}

/**
 * 识别命令工具名并返回其参数（跳过 sudo/env 等包装命令）。
 */
function resolveCommandTokens(
	tokens: string[],
): {tool: string; args: string[]} | null {
	let index = 0;

	// 跳过包装命令及其选项（含 `-u root` 这类短选项取值）
	while (index < tokens.length) {
		const name = path.basename(tokens[index]!).toLowerCase();
		if (!PREFIX_COMMANDS.has(name)) {
			break;
		}

		index += 1;

		while (index < tokens.length) {
			const option = tokens[index]!;
			if (!option.startsWith('-')) {
				break;
			}

			index += 1;

			// 单字母短选项且后面紧跟非选项值时，认为该值属于这个选项
			const candidate = tokens[index];
			if (
				/^-[A-Za-z]$/.test(option) &&
				candidate !== undefined &&
				!candidate.startsWith('-')
			) {
				index += 1;
			}
		}
	}

	if (index >= tokens.length) {
		return null;
	}

	const rawTool = path.basename(tokens[index]!).toLowerCase();

	// git 需要额外识别子命令（这里只关心 git clean）
	if (rawTool === 'git' || rawTool === 'git.exe') {
		const subcommand = tokens[index + 1]?.toLowerCase();
		if (subcommand !== 'clean') {
			return null;
		}

		return {tool: 'git clean', args: tokens.slice(index + 2)};
	}

	const tool = TARGET_TOOL_ALIASES[rawTool];
	if (!tool || !TARGET_TOOLS.has(tool)) {
		return null;
	}

	return {tool, args: tokens.slice(index + 1)};
}

/**
 * 收集位置参数形式的路径（rm / rmdir / unlink / del / git clean 等）。
 *
 * `--` 之后的参数一律视为路径；之前以 `-` 开头的视为选项。
 * Windows cmd 的 del/erase 使用 `/f`、`/s`、`/q` 这类单字母开关。
 */
function collectPositionalPaths(
	args: string[],
	options: {windowsFlags?: boolean} = {},
): string[] {
	const results: string[] = [];
	let afterSeparator = false;

	for (const arg of args) {
		if (!afterSeparator && arg === '--') {
			afterSeparator = true;
			continue;
		}

		if (!afterSeparator && arg.startsWith('-')) {
			continue;
		}

		if (!afterSeparator && options.windowsFlags && /^\/[a-z]$/i.test(arg)) {
			continue;
		}

		results.push(arg);
	}

	return results;
}

/**
 * 收集 PowerShell Remove-Item 的路径参数。
 *
 * 只识别 `-Path` / `-LiteralPath` 与位置参数，其余 `-Recurse` 等开关直接忽略。
 */
function collectPowerShellPaths(args: string[]): string[] {
	const results: string[] = [];
	let expectValue = false;

	for (const arg of args) {
		const lower = arg.toLowerCase();

		if (expectValue) {
			results.push(arg);
			expectValue = false;
			continue;
		}

		if (lower === '-path' || lower === '-literalpath') {
			expectValue = true;
			continue;
		}

		if (arg.startsWith('-')) {
			continue;
		}

		results.push(arg);
	}

	return results;
}

/**
 * 按工具类型收集候选目标路径。
 */
function collectTargets(tool: string, args: string[]): string[] {
	switch (tool) {
		case 'rm':
		case 'rmdir':
		case 'unlink':
			return collectPositionalPaths(args);
		case 'del':
			return collectPositionalPaths(args, {windowsFlags: true});
		case 'remove-item':
			return collectPowerShellPaths(args);
		case 'dd':
			return args
				.filter(arg => arg.toLowerCase().startsWith('of='))
				.map(arg => arg.slice(3));
		case 'git clean': {
			const paths = collectPositionalPaths(args);
			// 不带路径时 git clean 作用于整个工作目录
			return paths.length > 0 ? paths : ['.'];
		}
		default:
			return [];
	}
}

/**
 * 归一化比较用字符串：Windows 下路径大小写不敏感。
 */
function normalizeForCompare(value: string): string {
	const normalized = path.normalize(value);
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 判断 child 是否等于 parent 或位于 parent 之内。
 */
export function isPathInside(child: string, parent: string): boolean {
	const normalizedChild = normalizeForCompare(child);
	const normalizedParent = normalizeForCompare(parent);

	if (normalizedChild === normalizedParent) {
		return true;
	}

	const parentWithSeparator = normalizedParent.endsWith(path.sep)
		? normalizedParent
		: `${normalizedParent}${path.sep}`;

	return normalizedChild.startsWith(parentWithSeparator);
}

/**
 * 拒绝把文件系统根、用户家目录及其上级作为授权目录。
 */
function isUnsafeGrantRoot(target: string): boolean {
	const normalizedTarget = normalizeForCompare(target);

	// 文件系统根（`/` 或 `C:\`）
	if (normalizedTarget === normalizeForCompare(path.parse(target).root)) {
		return true;
	}

	const home = normalizeForCompare(os.homedir());

	// 家目录本身
	if (normalizedTarget === home) {
		return true;
	}

	// 家目录的上级（如 `/Users`、`C:\Users`）
	if (isPathInside(home, normalizedTarget)) {
		return true;
	}

	return false;
}

/**
 * 把原始路径归一化为绝对路径；无法安全授权时返回 null。
 */
function normalizeTarget(raw: string, workingDirectory: string): string | null {
	const trimmed = raw.trim();

	if (!trimmed) {
		return null;
	}

	// 变量 / 命令替换 / 通配符 / 花括号展开 / 重定向残留：不做静态授权
	if (DYNAMIC_TARGET.test(trimmed)) {
		return null;
	}

	// 远程 SSH 目录无法解析成本地绝对路径
	if (workingDirectory.includes('://')) {
		return null;
	}

	let expanded = trimmed;
	if (expanded === '~') {
		expanded = os.homedir();
	} else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
		expanded = path.join(os.homedir(), expanded.slice(2));
	}

	const resolved = path.resolve(workingDirectory || process.cwd(), expanded);
	const normalized = path.normalize(resolved);

	if (!path.isAbsolute(normalized) || isUnsafeGrantRoot(normalized)) {
		return null;
	}

	return normalized;
}

/**
 * 解析一条完整命令中「可被目录级授权覆盖」的目标目录。
 *
 * 只统计首个可识别命令的目标；混合命令（`rm a && rmdir b`）中其它工具的目标
 * 不参与本次授权，避免一次点击放行多种破坏性操作。
 *
 * `grantEligible` 只有在「命令的每一段都能识别为同一个删除型工具」时才为 true，
 * 这样 `cd x && rm -rf y` 这类会改变解析基准的写法不会被误判成 `x` 下的路径。
 */
export function analyzeSensitiveCommandTargets(
	command: string,
	workingDirectory: string,
): SensitiveCommandTargetAnalysis {
	const segments = splitCommandSegments(command);
	const directories = new Set<string>();
	let tool = '';
	let grantEligible = segments.length > 0;

	for (const segment of segments) {
		const tokens = stripRedirections(tokenizeCommand(segment));
		const resolved = resolveCommandTokens(tokens);

		if (!resolved) {
			// 段内没有可识别的删除型命令（如 cd、echo）：不允许长期授权
			grantEligible = false;
			continue;
		}

		if (!tool) {
			tool = resolved.tool;
		}

		// 混入其它工具：本次只统计同一工具的目标，且不提供长期授权
		if (resolved.tool !== tool) {
			grantEligible = false;
			continue;
		}

		for (const raw of collectTargets(resolved.tool, resolved.args)) {
			const normalized = normalizeTarget(raw, workingDirectory);
			if (normalized) {
				directories.add(normalized);
			}
		}
	}

	// 没有任何可解析目标时，也无从授权
	if (directories.size === 0) {
		grantEligible = false;
	}

	return {tool, directories: [...directories], grantEligible};
}

/**
 * 判断一条命令是否已被目录级授权完全覆盖：
 * 工具名一致，且解析出的每个目标都落在某个已授权目录（含子目录）内。
 */
export function isCommandTargetGranted(
	command: string,
	workingDirectory: string,
	grants: readonly SensitiveCommandDirectoryGrant[],
): boolean {
	if (grants.length === 0) {
		return false;
	}

	const analysis = analyzeSensitiveCommandTargets(command, workingDirectory);

	// 混合命令（含 cd / 其它工具）无法保证只覆盖已授权的删除操作，继续询问
	if (
		!analysis.grantEligible ||
		!analysis.tool ||
		analysis.directories.length === 0
	) {
		return false;
	}

	const toolGrants = grants.filter(
		grant => grant.tool.trim().toLowerCase() === analysis.tool,
	);

	if (toolGrants.length === 0) {
		return false;
	}

	return analysis.directories.every(directory =>
		toolGrants.some(grant => isPathInside(directory, grant.directory)),
	);
}
