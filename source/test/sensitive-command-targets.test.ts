import test from 'ava';
import os from 'node:os';
import path from 'node:path';
import {
	analyzeSensitiveCommandTargets,
	isCommandTargetGranted,
	isPathInside,
} from '../utils/execution/sensitiveCommandTargets.js';

// 统一的解析基准目录，避免依赖运行测试时的 cwd
const WORKDIR = path.join(os.tmpdir(), 'snow-sensitive-targets');

/**
 * 构造一个已知安全的测试目录（不在根目录/家目录/家目录上级）。
 */
const SAFE_DIR = path.join(WORKDIR, 'project');

/**
 * 断言工具：解析 `rm` 类命令的目标目录。
 */
const analyze = (command: string, workdir = SAFE_DIR) =>
	analyzeSensitiveCommandTargets(command, workdir);

test('analyzeSensitiveCommandTargets: 解析 rm 后的相对路径为绝对路径', t => {
	const result = analyze('rm -rf ./build');

	t.is(result.tool, 'rm');
	t.deepEqual(result.directories, [path.resolve(SAFE_DIR, 'build')]);
	t.true(result.grantEligible);
});

test('analyzeSensitiveCommandTargets: 解析 rm 的多个目标并去重', t => {
	const result = analyze('rm -rf build dist build');

	t.is(result.tool, 'rm');
	t.is(result.directories.length, 2);
	t.true(result.directories.includes(path.resolve(SAFE_DIR, 'build')));
	t.true(result.directories.includes(path.resolve(SAFE_DIR, 'dist')));
});

test('analyzeSensitiveCommandTargets: 跳过选项与 -- 之后的路径都被当作目标', t => {
	const result = analyze('rm -rf -v -- ./a ./b');

	t.deepEqual(
		result.directories.sort(),
		[path.resolve(SAFE_DIR, 'a'), path.resolve(SAFE_DIR, 'b')].sort(),
	);
});

test('analyzeSensitiveCommandTargets: 绝对路径直接保留', t => {
	const target = path.join(SAFE_DIR, 'nested', 'cache');
	const result = analyze(`rm -rf "${target}"`);

	t.deepEqual(result.directories, [path.resolve(target)]);
});

test('analyzeSensitiveCommandTargets: 通配符/变量等无法静态解析的目标被忽略', t => {
	t.false(analyze('rm -rf *').grantEligible);
	t.deepEqual(analyze('rm -rf *').directories, []);

	t.false(analyze('rm -rf $TARGET').grantEligible);
	t.deepEqual(analyze('rm -rf $TARGET').directories, []);

	t.false(analyze('rm -rf `pwd`/build').grantEligible);
});

test('analyzeSensitiveCommandTargets: 忽略重定向目标', t => {
	const result = analyze('rm -rf ./build 2>/dev/null');

	t.deepEqual(result.directories, [path.resolve(SAFE_DIR, 'build')]);
});

test('analyzeSensitiveCommandTargets: cd 改变目录的复合命令不提供长期授权', t => {
	const result = analyze('cd build && rm -rf *');

	t.false(result.grantEligible);
});

test('analyzeSensitiveCommandTargets: 混入其它工具时不提供长期授权', t => {
	const mixed = analyze('rm -rf build && rmdir dist');
	t.false(mixed.grantEligible);

	const withGit = analyze('rm -rf build && git push --force');
	t.false(withGit.grantEligible);
});

test('analyzeSensitiveCommandTargets: 识别 PowerShell Remove-Item 路径参数', t => {
	const result = analyze('Remove-Item -Recurse -Path ./dist');

	t.is(result.tool, 'remove-item');
	t.deepEqual(result.directories, [path.resolve(SAFE_DIR, 'dist')]);
	t.true(result.grantEligible);
});

test('analyzeSensitiveCommandTargets: 识别 cmd del 的 /s 等开关', t => {
	const result = analyze('del /s /q builds');

	t.is(result.tool, 'del');
	t.deepEqual(result.directories, [path.resolve(SAFE_DIR, 'builds')]);
});

test('analyzeSensitiveCommandTargets: 识别 dd 的 of= 目标', t => {
	const result = analyze(
		`dd if=/dev/zero of=${path.join(SAFE_DIR, 'disk.img')}`,
	);

	t.is(result.tool, 'dd');
	t.deepEqual(result.directories, [path.resolve(SAFE_DIR, 'disk.img')]);
});

test('analyzeSensitiveCommandTargets: git clean 不带路径时视为工作目录', t => {
	const result = analyze('git clean -fd');

	t.is(result.tool, 'git clean');
	t.deepEqual(result.directories, [path.resolve(SAFE_DIR)]);
});

test('analyzeSensitiveCommandTargets: 跳过 sudo 等包装命令', t => {
	const result = analyze('sudo -u root rm -rf ./cache');

	t.is(result.tool, 'rm');
	t.deepEqual(result.directories, [path.resolve(SAFE_DIR, 'cache')]);
});

test('analyzeSensitiveCommandTargets: 远程 SSH 工作目录不解析', t => {
	const result = analyzeSensitiveCommandTargets(
		'rm -rf ./build',
		'ssh://user@host:22/var/www',
	);

	t.deepEqual(result.directories, []);
	t.false(result.grantEligible);
});

test('isPathInside: 同一目录与子目录都算命中，兄弟目录不算', t => {
	const parent = path.join(SAFE_DIR, 'build');

	t.true(isPathInside(parent, parent));
	t.true(isPathInside(path.join(parent, 'deep', 'file.txt'), parent));
	t.false(isPathInside(path.join(SAFE_DIR, 'build2'), parent));
});

test('isCommandTargetGranted: 已授权目录（含子目录）放行，其它目录仍需确认', t => {
	const grantedDir = path.join(SAFE_DIR, 'build');
	const grants = [{tool: 'rm', directory: grantedDir, approvedAt: 0}];

	t.true(isCommandTargetGranted('rm -rf ./build', SAFE_DIR, grants));
	t.true(isCommandTargetGranted('rm -rf ./build/nested', SAFE_DIR, grants));

	// 其它目录、其它工具、通配符写法都不应被放行
	t.false(isCommandTargetGranted('rm -rf ./dist', SAFE_DIR, grants));
	t.false(isCommandTargetGranted('rmdir ./build', SAFE_DIR, grants));
	t.false(isCommandTargetGranted('rm -rf *', SAFE_DIR, grants));
	t.false(
		isCommandTargetGranted('rm -rf ./build && git push', SAFE_DIR, grants),
	);
});

test('isCommandTargetGranted: 无授权条目时一律不放行', t => {
	t.false(isCommandTargetGranted('rm -rf ./build', SAFE_DIR, []));
});

test('analyzeSensitiveCommandTargets: 家目录与文件系统根不参与授权', t => {
	const home = os.homedir();

	t.false(analyze(`rm -rf "${home}"`, SAFE_DIR).grantEligible);
	t.false(analyze('rm -rf /', SAFE_DIR).grantEligible);

	if (process.platform === 'win32') {
		t.false(analyze('rm -rf C:\\\\', SAFE_DIR).grantEligible);
	}
});
