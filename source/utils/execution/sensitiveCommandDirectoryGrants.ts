/**
 * 敏感命令「目录级授权」的读写入口。
 *
 * 把「解析命令目标目录」与「落盘 permissions.json」两件事收敛到一处，
 * 供主流程（toolConfirmationFlow）、YOLO 权限检查、子代理与 teammate 审批复用，
 * 避免各处重复实现导致行为不一致。
 */

import {
	analyzeSensitiveCommandTargets,
	isCommandTargetGranted,
} from './sensitiveCommandTargets.js';
import {
	addSensitiveCommandDirectoryGrant,
	loadSensitiveCommandDirectoryGrants,
} from '../config/permissionsConfig.js';

/**
 * 判断一条敏感命令是否已被目录级授权完全覆盖。
 *
 * 授权表固定读写项目根目录（`configDirectory`）的 `.snow/permissions.json`；
 * 命令里的相对路径按命令自身的执行目录（`executionDirectory`）解析。
 *
 * 任何一步无法确定（命令解析不出目标、无授权条目）都返回 false，
 * 让调用方继续保持「需要确认」的安全默认。
 */
export function isSensitiveCommandGrantedForDirectory(
	command: string,
	executionDirectory: string,
	configDirectory: string = process.cwd(),
): boolean {
	if (!command.trim()) {
		return false;
	}

	const grants = loadSensitiveCommandDirectoryGrants(configDirectory);

	return isCommandTargetGranted(command, executionDirectory, grants);
}

/**
 * 解析一条命令可被长期授权的目标目录列表（供 UI 展示 / 写入授权）。
 *
 * 仅当命令结构足够简单（整条命令都是同一个删除型工具）且目标可静态解析时
 * 才返回非空数组；其余情况返回空数组，调用方据此不展示授权选项。
 */
export function analyzeSensitiveCommandTargetDirectories(
	command: string,
	executionDirectory: string,
): string[] {
	const analysis = analyzeSensitiveCommandTargets(command, executionDirectory);

	if (!analysis.grantEligible || !analysis.tool) {
		return [];
	}

	return analysis.directories;
}

/**
 * 把一条命令的目标目录写入目录级授权表。
 *
 * 只有能静态解析出明确目标目录的命令才会写入；通配符、变量、根目录等
 * 无法安全授权的情况返回空数组，调用方据此回落到普通确认行为。
 *
 * @returns 实际写入的目录（已去重）
 */
export function grantSensitiveCommandTargetDirectories(
	command: string,
	executionDirectory: string,
	configDirectory: string = process.cwd(),
): string[] {
	const analysis = analyzeSensitiveCommandTargets(command, executionDirectory);

	// 只有「整条命令都是同一个删除型工具」时才允许落盘长期授权
	if (!analysis.grantEligible || !analysis.tool) {
		return [];
	}

	if (analysis.directories.length === 0) {
		return [];
	}

	for (const directory of analysis.directories) {
		addSensitiveCommandDirectoryGrant(configDirectory, {
			tool: analysis.tool,
			directory,
		});
	}

	return analysis.directories;
}

/**
 * 从 tool 参数（toolArgs）中取出命令与执行目录，简化调用方代码。
 *
 * 返回 null 表示参数里没有可用的命令文本。
 */
export function extractCommandContext(
	toolArgs: any,
): {command: string; executionDirectory: string} | null {
	const command = typeof toolArgs?.command === 'string' ? toolArgs.command : '';

	if (!command.trim()) {
		return null;
	}

	const executionDirectory =
		typeof toolArgs?.workingDirectory === 'string' &&
		toolArgs.workingDirectory.trim()
			? toolArgs.workingDirectory
			: process.cwd();

	return {command, executionDirectory};
}
