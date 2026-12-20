/**
 * 敏感命令「目录解析 + 目录级授权」的用例表驱动测试。
 *
 * 这个文件的设计目标是「你自己改表就能测」：
 *  1. COMMAND_CASES —— 只测「命令 → 解析出哪些目录 / 能否长期授权」
 *  2. GRANT_CASES   —— 测端到端：先授权，再执行下一条命令，看是否被放行
 *
 * 你只需要在表里追加一行对象即可增加用例，不用写新的 test() 调用。
 * 表里的相对路径会自动按 workdir 解析成绝对路径再断言，因此跨平台可跑。
 *
 * 运行方式：
 *   npx ava source/test/sensitive-command-directory-grants.test.ts
 */

import test from 'ava';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
	analyzeSensitiveCommandTargets,
	isCommandTargetGranted,
} from '../utils/execution/sensitiveCommandTargets.js';
import {
	analyzeSensitiveCommandTargetDirectories,
	grantSensitiveCommandTargetDirectories,
	isSensitiveCommandGrantedForDirectory,
} from '../utils/execution/sensitiveCommandDirectoryGrants.js';
import {loadSensitiveCommandDirectoryGrants} from '../utils/config/permissionsConfig.js';

// ============================================================================
// 公共基准目录：所有用例默认在这个目录下解析相对路径
// ============================================================================

const WORKDIR = path.join(os.tmpdir(), 'snow-grant-test', 'project');

/** 把「相对路径 / 绝对路径」统一解析成绝对路径（用于断言） */
const resolveIn = (value: string, workdir = WORKDIR): string =>
	path.resolve(workdir, value);

/** 排序后比较，避免因解析顺序不同导致误报 */
const sorted = (values: readonly string[]): string[] => [...values].sort();

// ============================================================================
// 表 1：命令解析用例（改这里就能加用例）
// ============================================================================

type CommandCase = {
	/** 用例名（会出现在测试输出里） */
	name: string;
	/** 要执行的完整命令 */
	command: string;
	/** 解析基准目录，缺省用 WORKDIR */
	workdir?: string;
	/** 期望识别出的工具标识 */
	expectTool: string;
	/** 期望解析出的目标目录（相对值按 workdir 解析） */
	expectDirs: string[];
	/** 期望是否允许写入长期授权 */
	expectGrantEligible: boolean;
};

export const COMMAND_CASES: CommandCase[] = [
	{
		name: 'rm -rf 相对目录',
		command: 'rm -rf ./build',
		expectTool: 'rm',
		expectDirs: ['build'],
		expectGrantEligible: true,
	},
	{
		name: 'rm 多个目标并去重',
		command: 'rm -rf build dist build',
		expectTool: 'rm',
		expectDirs: ['build', 'dist'],
		expectGrantEligible: true,
	},
	{
		name: 'rm 绝对路径（带空格与引号）',
		command: 'rm -rf "my folder/cache"',
		expectTool: 'rm',
		expectDirs: ['my folder/cache'],
		expectGrantEligible: true,
	},
	{
		name: 'rm 带 -- 分隔符',
		command: 'rm -rf -v -- ./a ./b',
		expectTool: 'rm',
		expectDirs: ['a', 'b'],
		expectGrantEligible: true,
	},
	{
		name: 'rm 通配符无法授权',
		command: 'rm -rf *',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: 'rm 变量无法授权',
		command: 'rm -rf $TARGET_DIR',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: 'rm 命令替换无法授权',
		command: 'rm -rf `pwd`/build',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: 'rm 重定向目标被剔除',
		command: 'rm -rf ./build 2>/dev/null',
		expectTool: 'rm',
		expectDirs: ['build'],
		expectGrantEligible: true,
	},
	{
		name: 'rm 无参数（无法确定目标）',
		command: 'rm -rf',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: 'cd 改变目录的复合命令不授权',
		command: 'cd build && rm -rf *',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: '混入其它删除工具不授权',
		command: 'rm -rf build && rmdir dist',
		expectTool: 'rm',
		expectDirs: ['build'],
		expectGrantEligible: false,
	},
	{
		name: '混入非删除工具不授权',
		command: 'rm -rf build && git push --force',
		expectTool: 'rm',
		expectDirs: ['build'],
		expectGrantEligible: false,
	},
	{
		name: 'rmdir 目录',
		command: 'rmdir ./old-dir',
		expectTool: 'rmdir',
		expectDirs: ['old-dir'],
		expectGrantEligible: true,
	},
	{
		name: 'unlink 文件',
		command: 'unlink ./tmp.log',
		expectTool: 'unlink',
		expectDirs: ['tmp.log'],
		expectGrantEligible: true,
	},
	{
		name: 'PowerShell Remove-Item -Path',
		command: 'Remove-Item -Recurse -Path ./dist',
		expectTool: 'remove-item',
		expectDirs: ['dist'],
		expectGrantEligible: true,
	},
	{
		name: 'PowerShell Remove-Item -LiteralPath 带空格',
		command: 'Remove-Item -LiteralPath "./build output"',
		expectTool: 'remove-item',
		expectDirs: ['build output'],
		expectGrantEligible: true,
	},
	{
		name: 'cmd del /s /q',
		command: 'del /s /q builds',
		expectTool: 'del',
		expectDirs: ['builds'],
		expectGrantEligible: true,
	},
	{
		name: 'dd of= 目标',
		command: 'dd if=/dev/zero of=./disk.img',
		expectTool: 'dd',
		expectDirs: ['disk.img'],
		expectGrantEligible: true,
	},
	{
		name: 'git clean 不带路径视为工作目录',
		command: 'git clean -fd',
		expectTool: 'git clean',
		expectDirs: ['.'],
		expectGrantEligible: true,
	},
	{
		name: 'sudo 包装后仍能识别',
		command: 'sudo -u root rm -rf ./cache',
		expectTool: 'rm',
		expectDirs: ['cache'],
		expectGrantEligible: true,
	},
	{
		name: '父目录穿越被归一化',
		command: 'rm -rf ../sibling/tmp',
		expectTool: 'rm',
		expectDirs: ['../sibling/tmp'],
		expectGrantEligible: true,
	},
	{
		name: '远程 SSH 工作目录不解析',
		command: 'rm -rf ./build',
		workdir: 'ssh://user@host:22/var/www',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: '家目录拒绝授权',
		command: `rm -rf "${os.homedir()}"`,
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: '文件系统根拒绝授权',
		command: 'rm -rf /',
		expectTool: 'rm',
		expectDirs: [],
		expectGrantEligible: false,
	},
	{
		name: '非删除类敏感命令不参与目录授权',
		command: 'chmod 777 ./script.sh',
		expectTool: '',
		expectDirs: [],
		expectGrantEligible: false,
	},
];

// 为表里每一行自动生成一个测试
for (const testCase of COMMAND_CASES) {
	test(`COMMAND_CASES | ${testCase.name}`, t => {
		const workdir = testCase.workdir ?? WORKDIR;
		const analysis = analyzeSensitiveCommandTargets(testCase.command, workdir);

		t.is(analysis.tool, testCase.expectTool, '工具标识不匹配');
		t.deepEqual(
			sorted(analysis.directories),
			sorted(testCase.expectDirs.map(dir => resolveIn(dir, workdir))),
			'目标目录不匹配',
		);
		t.is(
			analysis.grantEligible,
			testCase.expectGrantEligible,
			'可授权判定不匹配',
		);

		// UI 侧展示用的目录列表必须与「可授权」判定保持一致：
		// 不可授权时不能把目录显示出来诱导用户点击
		const uiDirs = analyzeSensitiveCommandTargetDirectories(
			testCase.command,
			workdir,
		);
		t.deepEqual(
			sorted(uiDirs),
			testCase.expectGrantEligible
				? sorted(testCase.expectDirs.map(dir => resolveIn(dir, workdir)))
				: [],
			'UI 展示目录不匹配',
		);
	});
}

// ============================================================================
// 表 2：端到端授权用例（授权 → 再次执行 → 是否放行）
// ============================================================================

type GrantCase = {
	/** 用例名 */
	name: string;
	/** 第一条命令：用户会在这里点「此命令操作 X 时不再询问」 */
	grantCommand: string;
	/** 期望实际写入授权表的目录（相对值按 WORKDIR 解析） */
	expectGrantedDirs: string[];
	/** 第二次要执行的命令 */
	nextCommand: string;
	/** 期望第二次是否被自动放行 */
	expectGranted: boolean;
};

export const GRANT_CASES: GrantCase[] = [
	{
		name: '同目录再次删除被放行',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./build',
		expectGranted: true,
	},
	{
		name: '子目录删除被放行',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./build/nested/cache',
		expectGranted: true,
	},
	{
		name: '兄弟目录仍需确认',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./dist',
		expectGranted: false,
	},
	{
		name: '前缀相似的目录仍需确认（build2 不等于 build）',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./build2',
		expectGranted: false,
	},
	{
		name: '不同删除工具仍需确认',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rmdir ./build',
		expectGranted: false,
	},
	{
		name: '通配符写法仍需确认',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./build/*',
		expectGranted: false,
	},
	{
		name: '混合命令仍需确认',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./build && git push --force',
		expectGranted: false,
	},
	{
		name: '多个目标需要全部命中才放行',
		grantCommand: 'rm -rf ./build',
		expectGrantedDirs: ['build'],
		nextCommand: 'rm -rf ./build ./outside',
		expectGranted: false,
	},
	{
		name: '多个目标先全部授权则放行',
		grantCommand: 'rm -rf ./build ./dist',
		expectGrantedDirs: ['build', 'dist'],
		nextCommand: 'rm -rf ./build ./dist',
		expectGranted: true,
	},
	{
		name: '不可授权的命令不写入任何目录',
		grantCommand: 'rm -rf *',
		expectGrantedDirs: [],
		nextCommand: 'rm -rf *',
		expectGranted: false,
	},
	{
		name: 'git clean 授权后工作目录内放行',
		grantCommand: 'git clean -fd',
		expectGrantedDirs: ['.'],
		nextCommand: 'git clean -fdx',
		expectGranted: true,
	},
];

for (const testCase of GRANT_CASES) {
	test(`GRANT_CASES | ${testCase.name}`, t => {
		// 每个用例用独立的临时目录做「配置目录」，绝不碰真实的 .snow/permissions.json
		const configDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'snow-grant-case-'),
		);

		try {
			// 1) 模拟用户点「此命令操作 X 时不再询问」
			const granted = grantSensitiveCommandTargetDirectories(
				testCase.grantCommand,
				WORKDIR,
				configDir,
			);

			t.deepEqual(
				sorted(granted),
				sorted(testCase.expectGrantedDirs.map(dir => resolveIn(dir))),
				'写入授权表的目录不匹配',
			);

			// 授权表落盘内容必须与返回值一致
			const stored = loadSensitiveCommandDirectoryGrants(configDir);
			t.deepEqual(
				sorted(stored.map(entry => entry.directory)),
				sorted(granted),
				'落盘授权与返回值不一致',
			);

			// 2) 用同一份配置判定下一条命令
			const result = isSensitiveCommandGrantedForDirectory(
				testCase.nextCommand,
				WORKDIR,
				configDir,
			);
			t.is(result, testCase.expectGranted, '二次判定结果不匹配');
		} finally {
			fs.rmSync(configDir, {recursive: true, force: true});
		}
	});
}

// ============================================================================
// 表 3：纯函数级辅助断言（不依赖磁盘）
// ============================================================================

/**
 * 直接调用 isCommandTargetGranted，验证「授权表内容 + 命令」的匹配语义。
 * 这里的 grants 是手写的，用来验证大小写、父目录覆盖等边界。
 */
type MatchCase = {
	name: string;
	command: string;
	grants: Array<{tool: string; directory: string}>;
	expectGranted: boolean;
};

export const MATCH_CASES: MatchCase[] = [
	{
		name: '授权父目录覆盖子目录',
		command: 'rm -rf ./build/nested',
		grants: [{tool: 'rm', directory: resolveIn('build')}],
		expectGranted: true,
	},
	{
		name: '授权目录本身',
		command: 'rm -rf ./build',
		grants: [{tool: 'rm', directory: resolveIn('build')}],
		expectGranted: true,
	},
	{
		name: '兄弟目录不覆盖',
		command: 'rm -rf ./dist',
		grants: [{tool: 'rm', directory: resolveIn('build')}],
		expectGranted: false,
	},
	{
		name: '前缀相似不覆盖',
		command: 'rm -rf ../project-2/build',
		grants: [{tool: 'rm', directory: resolveIn('build')}],
		expectGranted: false,
	},
	{
		name: '工具标识不区分大小写',
		command: 'Remove-Item -Recurse ./dist',
		grants: [{tool: 'REMOVE-ITEM', directory: resolveIn('dist')}],
		expectGranted: true,
	},
	{
		name: '空授权表不放行',
		command: 'rm -rf ./build',
		grants: [],
		expectGranted: false,
	},
];

for (const testCase of MATCH_CASES) {
	test(`MATCH_CASES | ${testCase.name}`, t => {
		const grants = testCase.grants.map(grant => ({
			tool: grant.tool,
			directory: grant.directory,
			approvedAt: 0,
		}));

		t.is(
			isCommandTargetGranted(testCase.command, WORKDIR, grants),
			testCase.expectGranted,
		);
	});
}
