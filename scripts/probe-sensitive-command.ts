/**
 * 敏感命令目录解析 / 目录级授权的命令行探针。
 *
 * 用途：不做真实删除，只用 terminal-execute 的入参（command + workingDirectory）
 * 复现工具在「二次确认」阶段看到的所有中间结果，方便你随手造参数排查预期。
 *
 * ---------------------------------------------------------------------------
 * 为什么提供多种入参写法？
 * Windows PowerShell 会吞掉 JSON 里的双引号，直接写 `--grant '{"command":"..."}'`
 * 很容易变成 `{command:...}`。所以这里提供「纯命令 + 工作目录」的写法，
 * 用单引号或双引号都不会出问题。
 * ---------------------------------------------------------------------------
 *
 * 用法（推荐在项目根目录执行）：
 *
 *   # 1) 分析一条命令（工作目录默认取当前目录）
 *   npm run probe:sensitive -- --cmd "rm -rf ./build"
 *
 *   # 2) 指定工作目录（模拟工具入参里的 workingDirectory）
 *   npm run probe:sensitive -- --workdir "E:/proj" --cmd "rm -rf ./build"
 *
 *   # 3) 授权 + 判定（模拟点过「此命令操作 X 时不再询问」后再执行）
 *   npm run probe:sensitive -- --workdir "E:/proj" \
 *     --grant-cmd "rm -rf ./build" \
 *     --check-cmd "rm -rf ./build/nested"
 *
 *   # 4) 直接喂完整的 terminal-execute 入参 JSON（bash / Git Bash / WSL 下更顺手）
 *   npm run probe:sensitive -- --json '{"command":"rm -rf ./build","workingDirectory":"E:/proj"}'
 *
 *   # 5) 批量：把命令写进文本文件，一行一条（# 开头为注释）
 *   npm run probe:sensitive -- --file ./my-cases.txt
 *
 *   # 6) 用项目真实的 .snow/permissions.json 判定（会读真实配置）
 *   npm run probe:sensitive -- --real-config --check-cmd "rm -rf ./build"
 *
 * 默认使用临时配置目录，绝不会写入项目的 .snow/permissions.json。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {analyzeSensitiveCommandTargets} from '../source/utils/execution/sensitiveCommandTargets.js';
import {
	analyzeSensitiveCommandTargetDirectories,
	extractCommandContext,
	grantSensitiveCommandTargetDirectories,
	isSensitiveCommandGrantedForDirectory,
} from '../source/utils/execution/sensitiveCommandDirectoryGrants.js';
import {isSensitiveCommand} from '../source/utils/execution/sensitiveCommandManager.js';
import {loadSensitiveCommandDirectoryGrants} from '../source/utils/config/permissionsConfig.js';

/** 一次待处理的任务 */
type Job = {
	/** analyze = 只分析；grant = 写授权；check = 判定是否已授权 */
	action: 'analyze' | 'grant' | 'check';
	/** terminal-execute 入参 */
	toolArgs: {command?: string; workingDirectory?: string};
	/** 来源描述，便于对照输出 */
	source: string;
};

/** 命令行解析结果 */
type CliOptions = {
	jobs: Job[];
	/** 全局默认工作目录（--workdir） */
	workdir?: string;
	/** 授权配置目录（--config-dir） */
	configDir?: string;
	/** 是否读写真实项目的 .snow/permissions.json */
	useRealConfig: boolean;
};

/**
 * 把「纯命令字符串」包装成 terminal-execute 入参。
 */
function buildToolArgs(
	command: string,
	workdir?: string,
): {command: string; workingDirectory?: string} {
	return workdir ? {command, workingDirectory: workdir} : {command};
}

/**
 * 尝试把一段文本解析成 JSON 入参；失败返回 null 并给出提示。
 *
 * 这里之所以单独返回 null 而不是静默退化，是因为 PowerShell 吞引号后
 * 文本形如 `{command:...}`，直接当命令分析会给出完全错误的结论。
 */
function tryParseJsonArgs(
	raw: string,
	actionLabel: string,
): {command?: string; workingDirectory?: string} | null {
	const trimmed = raw.trim();

	// 只有看起来像 JSON 对象才尝试解析
	if (!trimmed.startsWith('{')) {
		return null;
	}

	try {
		const parsed = JSON.parse(trimmed);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed as {command?: string; workingDirectory?: string};
		}
	} catch {
		// 落下去打印诊断
	}

	console.warn(
		[
			'',
			`⚠ ${actionLabel} 的 JSON 解析失败，已跳过：`,
			`  ${raw}`,
			'  常见原因：PowerShell 吞掉了双引号（" 被移除）。',
			'  建议改用：--cmd "rm -rf ./build"（可配合 --workdir）',
			'',
		].join('\n'),
	);

	return null;
}

/**
 * 读取用例文件：一行一条命令，# 开头为注释，空行忽略。
 */
function readCaseFile(filePath: string): string[] {
	const absolute = path.resolve(filePath);

	if (!fs.existsSync(absolute)) {
		throw new Error(`用例文件不存在：${absolute}`);
	}

	return fs
		.readFileSync(absolute, 'utf-8')
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0 && !line.startsWith('#'));
}

/**
 * 解析 argv（不含 node 与脚本路径）。
 */
function parseArgs(argv: string[]): CliOptions {
	const options: CliOptions = {jobs: [], useRealConfig: false};

	/** 记录「上一个动作」，供 --cmd / --json 复用 */
	let pendingAction: Job['action'] = 'analyze';

	const pushJob = (
		action: Job['action'],
		toolArgs: {command?: string; workingDirectory?: string},
		source: string,
	): void => {
		options.jobs.push({action, toolArgs, source});
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]!;
		const next = (): string => argv[++index] ?? '';

		switch (arg) {
			case '--workdir': {
				options.workdir = next();
				break;
			}

			case '--config-dir': {
				options.configDir = next();
				break;
			}

			case '--real-config': {
				options.useRealConfig = true;
				break;
			}

			case '--analyze':
			case '--check':
			case '--grant': {
				// 切换后续 --cmd / --json 的动作类型
				pendingAction =
					arg === '--analyze'
						? 'analyze'
						: arg === '--check'
						? 'check'
						: 'grant';
				break;
			}

			case '--cmd': {
				const command = next();
				pushJob(
					pendingAction,
					buildToolArgs(command, options.workdir),
					`--cmd ${command}`,
				);
				break;
			}

			case '--json': {
				const raw = next();
				const parsed = tryParseJsonArgs(raw, '--json');
				if (parsed) {
					// 入参自身没给工作目录时，用全局 --workdir 兜底
					const toolArgs =
						parsed.workingDirectory || !options.workdir
							? parsed
							: {...parsed, workingDirectory: options.workdir};
					pushJob(pendingAction, toolArgs, `--json ${raw}`);
				}

				break;
			}

			case '--file': {
				const filePath = next();
				for (const command of readCaseFile(filePath)) {
					pushJob(
						pendingAction,
						buildToolArgs(command, options.workdir),
						`${filePath}: ${command}`,
					);
				}

				break;
			}

			case '-h':
			case '--help': {
				printHelp();
				process.exit(0);
				break;
			}

			default: {
				// 位置参数：当作一条待分析的命令（最省事的写法）
				if (!arg.startsWith('-')) {
					pushJob(pendingAction, buildToolArgs(arg, options.workdir), arg);
				}

				break;
			}
		}
	}

	return options;
}

/** 打印帮助 */
function printHelp(): void {
	console.log(
		[
			'敏感命令目录解析探针（只读分析，不会真的删除文件）',
			'',
			'用法: npm run probe:sensitive -- <入参> [选项]',
			'',
			'入参:',
			'   "<命令>"                 直接写命令（默认动作=分析）',
			'   --cmd "<命令>"           显式指定一条命令',
			'   --json \'{"command":...}\' 完整 terminal-execute 入参 JSON',
			'   --file <路径>            从文本文件读取多条命令（一行一条，# 为注释）',
			'',
			'动作（作用于其后的 --cmd / --json / --file）:',
			'   --analyze                只解析目标目录与可授权性（默认）',
			'   --grant                  模拟「此命令操作 X 时不再询问」，写入授权',
			'   --check                  判定该命令是否已被目录授权覆盖',
			'',
			'选项:',
			'   --workdir <目录>         命令的 workingDirectory（不入参时用 cwd）',
			'   --config-dir <目录>      授权配置目录（默认临时目录）',
			'   --real-config            读写当前项目的 .snow/permissions.json',
			'   -h, --help               显示帮助',
			'',
			'示例:',
			'   npm run probe:sensitive -- --cmd "rm -rf ./build"',
			'   npm run probe:sensitive -- --workdir "E:/proj" --grant --cmd "rm -rf ./build" --check --cmd "rm -rf ./build/x"',
		].join('\n'),
	);
}

/**
 * 打印一次「分析」结果。
 */
function runAnalyze(
	toolArgs: {command?: string; workingDirectory?: string},
	configDir: string,
): void {
	const context = extractCommandContext(toolArgs);

	if (!context) {
		console.log('✗ 入参中没有可用的 command 文本，工具不会命中目录逻辑');
		return;
	}

	console.log(`command           : ${context.command}`);
	console.log(`executionDirectory: ${context.executionDirectory}`);

	// ① 敏感规则命中情况
	const sensitive = isSensitiveCommand(context.command);
	console.log(`isSensitive       : ${sensitive.isSensitive}`);
	if (sensitive.matchedCommand) {
		console.log(`matchedPattern    : ${sensitive.matchedCommand.pattern}`);
	}

	// ② 目录解析
	const analysis = analyzeSensitiveCommandTargets(
		context.command,
		context.executionDirectory,
	);
	console.log(`tool              : ${analysis.tool || '(未识别)'}`);
	console.log(`grantEligible     : ${analysis.grantEligible}`);
	console.log(
		`directories       : ${
			analysis.directories.length > 0
				? analysis.directories.join('\n                    ')
				: '(无)'
		}`,
	);

	// ③ UI 会展示的授权项
	const uiDirectories = analyzeSensitiveCommandTargetDirectories(
		context.command,
		context.executionDirectory,
	);
	console.log(
		`UI 授权选项        : ${
			uiDirectories.length > 0
				? `批准(此命令操作 ${uiDirectories.join(', ')} 时不再询问)`
				: '不显示（无法安全授权）'
		}`,
	);

	// ④ 当前授权表下的最终判定
	const granted = isSensitiveCommandGrantedForDirectory(
		context.command,
		context.executionDirectory,
		configDir,
	);
	console.log(`已授权放行         : ${granted}`);
	console.log(
		`最终结果           : ${
			!sensitive.isSensitive
				? '未命中敏感规则，按普通命令处理'
				: granted
				? '自动放行（不再弹二次确认）'
				: '需要二次确认（弹窗）'
		}`,
	);
}

/**
 * 打印一次「授权」结果。
 */
function runGrant(
	toolArgs: {command?: string; workingDirectory?: string},
	configDir: string,
): void {
	const context = extractCommandContext(toolArgs);

	if (!context) {
		console.log('✗ 入参中没有可用的 command 文本，未写入任何授权');
		return;
	}

	const granted = grantSensitiveCommandTargetDirectories(
		context.command,
		context.executionDirectory,
		configDir,
	);

	if (granted.length === 0) {
		console.log(
			'✗ 该命令无法安全授权（通配符 / 变量 / 混合命令 / 根目录 / 非删除类），未写入',
		);
		return;
	}

	console.log('✓ 已写入授权目录：');
	for (const directory of granted) {
		console.log(`  - ${directory}`);
	}

	const stored = loadSensitiveCommandDirectoryGrants(configDir);
	console.log(`授权表条目数       : ${stored.length}`);
}

/**
 * 打印一次「判定」结果。
 */
function runCheck(
	toolArgs: {command?: string; workingDirectory?: string},
	configDir: string,
): void {
	const context = extractCommandContext(toolArgs);

	if (!context) {
		console.log('✗ 入参中没有可用的 command 文本');
		return;
	}

	const granted = isSensitiveCommandGrantedForDirectory(
		context.command,
		context.executionDirectory,
		configDir,
	);

	console.log(`已授权放行         : ${granted}`);
	console.log(
		`判定依据           : ${
			granted
				? '目标目录全部落在授权目录（含子目录）内'
				: '未命中授权（仍需二次确认）'
		}`,
	);
}

/**
 * 决定使用哪个配置目录：
 * - --real-config：当前项目（会读写 .snow/permissions.json）
 * - --config-dir：用户指定目录
 * - 否则：临时目录（安全默认，不污染项目配置）
 */
function resolveConfigDir(options: CliOptions): string {
	if (options.useRealConfig) {
		return process.cwd();
	}

	if (options.configDir) {
		const absolute = path.resolve(options.configDir);
		fs.mkdirSync(absolute, {recursive: true});
		return absolute;
	}

	const tempDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'snow-sensitive-probe-'),
	);
	return tempDir;
}

function main(): void {
	const options = parseArgs(process.argv.slice(2));

	if (options.jobs.length === 0) {
		printHelp();
		process.exit(1);
	}

	const configDir = resolveConfigDir(options);

	console.log(`配置目录           : ${configDir}`);
	if (!options.useRealConfig) {
		console.log(
			'（临时目录，不会污染项目配置；要读真实配置请加 --real-config）',
		);
	}

	for (const job of options.jobs) {
		const label =
			job.action === 'analyze'
				? '分析'
				: job.action === 'grant'
				? '授权'
				: '判定';

		console.log(`\n${'='.repeat(70)}`);
		console.log(`[${label}] ${job.source}`);
		console.log('='.repeat(70));

		if (job.action === 'analyze') {
			runAnalyze(job.toolArgs, configDir);
		} else if (job.action === 'grant') {
			runGrant(job.toolArgs, configDir);
		} else {
			runCheck(job.toolArgs, configDir);
		}
	}

	console.log('');
}

main();
