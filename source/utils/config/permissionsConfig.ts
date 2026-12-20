import {join} from 'path';
import {readFileSync, writeFileSync, existsSync, mkdirSync} from 'fs';

const SNOW_DIR = '.snow';
const PERMISSIONS_FILE = 'permissions.json';

/**
 * 目录级授权条目：某条敏感命令（工具）在指定目录下不再询问。
 *
 * 典型场景：用户确认过 `rm -rf ./build` 并选择「该目录下不再询问」，
 * 之后 `rm` 在 `./build`（含子目录）下执行时自动放行。
 */
export interface SensitiveCommandDirectoryGrant {
	/** 归一化后的命令工具标识，如 `rm`、`rmdir`、`remove-item` */
	tool: string;
	/** 归一化后的绝对目录路径 */
	directory: string;
	/** 授权创建时间（epoch ms），便于排查来源 */
	approvedAt: number;
}

export interface PermissionsConfig {
	alwaysApprovedTools: string[];
	/** 敏感命令的目录级授权列表 */
	sensitiveCommandDirectories?: SensitiveCommandDirectoryGrant[];
}

const DEFAULT_CONFIG: PermissionsConfig = {
	alwaysApprovedTools: [],
	sensitiveCommandDirectories: [],
};

/**
 * 校验并归一化单条目录授权（丢弃格式不合法的条目，避免脏数据放行命令）。
 */
function sanitizeDirectoryGrant(
	value: unknown,
): SensitiveCommandDirectoryGrant | null {
	if (!value || typeof value !== 'object') {
		return null;
	}

	const record = value as Record<string, unknown>;
	const tool = typeof record['tool'] === 'string' ? record['tool'].trim() : '';
	const directory =
		typeof record['directory'] === 'string' ? record['directory'].trim() : '';

	// tool / directory 缺失的条目无意义，直接丢弃
	if (!tool || !directory) {
		return null;
	}

	const approvedAt =
		typeof record['approvedAt'] === 'number' &&
		Number.isFinite(record['approvedAt'])
			? record['approvedAt']
			: 0;

	return {tool, directory, approvedAt};
}

/**
 * 获取项目的 .snow 目录路径
 */
function getSnowDirPath(workingDirectory: string): string {
	return join(workingDirectory, SNOW_DIR);
}

/**
 * 获取权限配置文件路径
 */
function getPermissionsFilePath(workingDirectory: string): string {
	return join(getSnowDirPath(workingDirectory), PERMISSIONS_FILE);
}

/**
 * 确保 .snow 目录存在
 */
function ensureConfigDirectory(workingDirectory: string): void {
	const snowDir = getSnowDirPath(workingDirectory);
	if (!existsSync(snowDir)) {
		mkdirSync(snowDir, {recursive: true});
	}
}

/**
 * 加载权限配置
 */
export function loadPermissionsConfig(
	workingDirectory: string,
): PermissionsConfig {
	ensureConfigDirectory(workingDirectory);
	const configPath = getPermissionsFilePath(workingDirectory);

	if (!existsSync(configPath)) {
		return {...DEFAULT_CONFIG};
	}

	try {
		const configData = readFileSync(configPath, 'utf-8');
		const config = JSON.parse(configData);

		// 目录授权是后加字段：旧配置文件没有它时必须回退为空数组
		const rawGrants = Array.isArray(config.sensitiveCommandDirectories)
			? config.sensitiveCommandDirectories
			: [];

		return {
			alwaysApprovedTools: Array.isArray(config.alwaysApprovedTools)
				? config.alwaysApprovedTools
				: [],
			sensitiveCommandDirectories: rawGrants
				.map((entry: unknown) => sanitizeDirectoryGrant(entry))
				.filter(
					(
						grant: SensitiveCommandDirectoryGrant | null,
					): grant is SensitiveCommandDirectoryGrant => grant !== null,
				),
		};
	} catch (error) {
		console.error('Failed to load permissions config:', error);
		return {...DEFAULT_CONFIG};
	}
}

/**
 * 保存权限配置
 */
export function savePermissionsConfig(
	workingDirectory: string,
	config: PermissionsConfig,
): void {
	ensureConfigDirectory(workingDirectory);
	const configPath = getPermissionsFilePath(workingDirectory);

	try {
		const configData = JSON.stringify(config, null, 2);
		writeFileSync(configPath, configData, 'utf-8');
	} catch (error) {
		console.error('Failed to save permissions config:', error);
		throw error;
	}
}

/**
 * 添加工具到始终批准列表
 */
export function addToolToPermissions(
	workingDirectory: string,
	toolName: string,
): void {
	const config = loadPermissionsConfig(workingDirectory);
	if (!config.alwaysApprovedTools.includes(toolName)) {
		config.alwaysApprovedTools.push(toolName);
		savePermissionsConfig(workingDirectory, config);
	}
}

/**
 * 批量添加工具到始终批准列表
 */
export function addMultipleToolsToPermissions(
	workingDirectory: string,
	toolNames: string[],
): void {
	const config = loadPermissionsConfig(workingDirectory);
	let modified = false;

	for (const toolName of toolNames) {
		if (!config.alwaysApprovedTools.includes(toolName)) {
			config.alwaysApprovedTools.push(toolName);
			modified = true;
		}
	}

	if (modified) {
		savePermissionsConfig(workingDirectory, config);
	}
}

/**
 * 从始终批准列表移除工具
 */
export function removeToolFromPermissions(
	workingDirectory: string,
	toolName: string,
): void {
	const config = loadPermissionsConfig(workingDirectory);
	const index = config.alwaysApprovedTools.indexOf(toolName);

	if (index !== -1) {
		config.alwaysApprovedTools.splice(index, 1);
		savePermissionsConfig(workingDirectory, config);
	}
}

/**
 * 清空所有始终批准的工具。
 *
 * 同时清空敏感命令的目录级授权——「全部清空」必须真的撤销全部长期放行，
 * 否则用户会以为目录授权已撤销，而 `rm` 仍在这些目录下被自动放行。
 */
export function clearAllPermissions(workingDirectory: string): void {
	savePermissionsConfig(workingDirectory, {alwaysApprovedTools: []});
}

/**
 * 读取全部敏感命令目录授权。
 */
export function loadSensitiveCommandDirectoryGrants(
	workingDirectory: string,
): SensitiveCommandDirectoryGrant[] {
	return (
		loadPermissionsConfig(workingDirectory).sensitiveCommandDirectories ?? []
	);
}

/**
 * 新增一条目录授权（同 tool + directory 已存在时不重复写入）。
 *
 * @returns 是否真的写入了磁盘
 */
export function addSensitiveCommandDirectoryGrant(
	workingDirectory: string,
	grant: Omit<SensitiveCommandDirectoryGrant, 'approvedAt'>,
): boolean {
	const tool = grant.tool.trim().toLowerCase();
	const directory = grant.directory.trim();

	if (!tool || !directory) {
		return false;
	}

	const config = loadPermissionsConfig(workingDirectory);
	const grants = config.sensitiveCommandDirectories ?? [];

	// Windows 下路径大小写不敏感，统一按小写比较，避免重复条目
	const isSameGrant = (existing: SensitiveCommandDirectoryGrant) =>
		existing.tool.trim().toLowerCase() === tool &&
		(process.platform === 'win32'
			? existing.directory.trim().toLowerCase() === directory.toLowerCase()
			: existing.directory.trim() === directory);

	if (grants.some(isSameGrant)) {
		return false;
	}

	config.sensitiveCommandDirectories = [
		...grants,
		{tool, directory, approvedAt: Date.now()},
	];
	savePermissionsConfig(workingDirectory, config);

	return true;
}

/**
 * 撤销某个目录的授权（可按 tool 精确撤销，也可撤销该目录下所有工具）。
 *
 * @returns 被移除的条目数量
 */
export function removeSensitiveCommandDirectoryGrants(
	workingDirectory: string,
	options: {tool?: string; directory?: string},
): number {
	const config = loadPermissionsConfig(workingDirectory);
	const grants = config.sensitiveCommandDirectories ?? [];

	const tool = options.tool?.trim().toLowerCase();
	const directory = options.directory?.trim();

	const remaining = grants.filter(grant => {
		const sameTool = tool ? grant.tool.trim().toLowerCase() === tool : true;
		const sameDirectory = directory
			? process.platform === 'win32'
				? grant.directory.trim().toLowerCase() === directory.toLowerCase()
				: grant.directory.trim() === directory
			: true;

		// 只保留不匹配条件的条目
		return !(sameTool && sameDirectory);
	});

	const removed = grants.length - remaining.length;
	if (removed > 0) {
		config.sensitiveCommandDirectories = remaining;
		savePermissionsConfig(workingDirectory, config);
	}

	return removed;
}

/**
 * 获取权限配置文件路径（用于调试）
 */
export function getPermissionsConfigFilePath(workingDirectory: string): string {
	return getPermissionsFilePath(workingDirectory);
}
