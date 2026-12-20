/**
 * 快速打包脚本（开发调试用）
 *
 * 与正式 build.mjs 的区别：
 * 1. 直接从 source/cli.tsx 打包，跳过 tsc 预编译到 dist/ 的步骤（省 ~19 秒）；
 * 2. 同样注入 build.mjs 里的各项 polyfill 与 require 包装；
 * 3. 产物输出到 bundle/cli.mjs，与正式产物路径一致，便于 launch.json 复用。
 *
 * 用法：node scripts/dev-bundle.mjs
 */

import * as esbuild from 'esbuild';
import { copyFileSync, existsSync, mkdirSync } from 'fs';
import { builtinModules } from 'module';
import { resolve } from 'path';

// 占位插件：react-devtools-core 是 ink 的可选开发依赖，这里用空模块替换
const stubPlugin = {
	name: 'stub',
	setup(build) {
		build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
			path: 'react-devtools-core',
			namespace: 'stub-ns',
		}));
		build.onLoad({ filter: /.*/, namespace: 'stub-ns' }, () => ({
			contents: 'export default {}',
		}));
	},
};

if (!existsSync('bundle')) {
	mkdirSync('bundle');
}

// 资源清单：运行期需要与 bundle 同目录的 WASM / worker / package.json
const assets = [
	['node_modules/sql.js/dist/sql-wasm.wasm', 'bundle/sql-wasm.wasm'],
	['node_modules/tiktoken/tiktoken_bg.wasm', 'bundle/tiktoken_bg.wasm'],
	['node_modules/pdfjs-dist/build/pdf.worker.mjs', 'bundle/pdf.worker.mjs'],
	['package.json', 'bundle/package.json'],
];

// 每轮构建后复制资源；watch 模式下只在首次执行（内容不变，重复复制无意义）
function copyAssets() {
	for (const [src, dest] of assets) {
		if (existsSync(src)) {
			copyFileSync(src, dest);
		}
	}
}

// 共享的 esbuild 配置（build 与 watch 两条路径完全一致）
const buildOptions = {
	// 关键差异：直接以 TS 源码为入口，不经过 dist/
	entryPoints: ['source/cli.tsx'],
	bundle: true,
	platform: 'node',
	target: 'node16',
	format: 'esm',
	outfile: 'bundle/cli.mjs',
	banner: {
		// 与 build.mjs 完全一致的运行时垫片（require 包装 + 各类 polyfill）
		js: `import { createRequire as _createRequire } from 'module';
import { fileURLToPath as _fileURLToPath } from 'url';
const __snow_raw_require = _createRequire(import.meta.url);
const __snow_create_canvas_stub = () => ({
  DOMMatrix: globalThis.DOMMatrix,
  ImageData: globalThis.ImageData,
  Path2D: globalThis.Path2D,
  createCanvas() {
    throw new Error('@napi-rs/canvas is not installed; PDF canvas rendering is unavailable.');
  }
});
const __snow_copy_require_properties = (targetRequire, sourceRequire) => {
  Object.assign(targetRequire, sourceRequire);
  targetRequire.resolve = sourceRequire.resolve;
  targetRequire.cache = sourceRequire.cache;
  targetRequire.extensions = sourceRequire.extensions;
  targetRequire.main = sourceRequire.main;
  return targetRequire;
};
const __snow_wrap_require = rawRequire => __snow_copy_require_properties((moduleName) => {
  if (moduleName === '@napi-rs/canvas') {
    try {
      return rawRequire(moduleName);
    } catch {
      return __snow_create_canvas_stub();
    }
  }
  return rawRequire(moduleName);
}, rawRequire);
const require = __snow_wrap_require(__snow_raw_require);
const __snow_module_builtin = __snow_raw_require('node:module');
const __snow_original_create_require = __snow_module_builtin.createRequire;
if (!__snow_module_builtin.__snow_canvas_require_patched) {
  __snow_module_builtin.createRequire = function createRequireWithSnowCanvasStub(filename) {
    return __snow_wrap_require(__snow_original_create_require.call(this, filename));
  };
  __snow_module_builtin.__snow_canvas_require_patched = true;
}
const __filename = _fileURLToPath(import.meta.url);
const __dirname = _fileURLToPath(new URL('.', import.meta.url));

if (typeof globalThis.File === 'undefined') {
  globalThis.File = class File {
    constructor(bits, name, options) { this.bits = bits; this.name = name; this.options = options; }
  };
}
if (typeof globalThis.FormData === 'undefined') {
  globalThis.FormData = class FormData {
    constructor() { this._data = new Map(); }
    append(key, value) { this._data.set(key, value); }
    get(key) { return this._data.get(key); }
  };
}
if (typeof globalThis.DOMMatrix === 'undefined') {
  globalThis.DOMMatrix = class DOMMatrix {
    constructor(init) {
      this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
      this.m11 = 1; this.m12 = 0; this.m13 = 0; this.m14 = 0;
      this.m21 = 0; this.m22 = 1; this.m23 = 0; this.m24 = 0;
      this.m31 = 0; this.m32 = 0; this.m33 = 1; this.m34 = 0;
      this.m41 = 0; this.m42 = 0; this.m43 = 0; this.m44 = 1;
      this.is2D = true; this.isIdentity = true;
      if (Array.isArray(init) && init.length === 6) {
        this.a = init[0]; this.b = init[1]; this.c = init[2];
        this.d = init[3]; this.e = init[4]; this.f = init[5];
        this.m11 = this.a; this.m12 = this.b;
        this.m21 = this.c; this.m22 = this.d;
        this.m41 = this.e; this.m42 = this.f;
      }
    }
    inverse() { return new DOMMatrix(); }
    multiply() { return new DOMMatrix(); }
    translate() { return new DOMMatrix(); }
    scale() { return new DOMMatrix(); }
    rotate() { return new DOMMatrix(); }
    scaleSelf() { return this; }
    translateSelf() { return this; }
    transformPoint() { return { x: 0, y: 0, z: 0, w: 1 }; }
  };
}
if (typeof globalThis.ImageData === 'undefined') {
  globalThis.ImageData = class ImageData {
    constructor(sw, sh) {
      if (sw instanceof Uint8ClampedArray) {
        this.data = sw; this.width = sh; this.height = sw.length / (4 * sh);
      } else {
        this.width = sw; this.height = sh;
        this.data = new Uint8ClampedArray(sw * sh * 4);
      }
    }
  };
}
if (typeof globalThis.Path2D === 'undefined') {
  globalThis.Path2D = class Path2D {
    constructor() {}
    addPath() {} closePath() {} moveTo() {} lineTo() {}
    bezierCurveTo() {} quadraticCurveTo() {} arc() {} arcTo() {}
    ellipse() {} rect() {}
  };
}`,
	},
	external: [
		...builtinModules,
		...builtinModules.map(m => `node:${m}`),
		'sharp',
		'@napi-rs/canvas',
		'ssh2',
		'cpu-features',
		'@vscode/ripgrep',
	],
	alias: {
		// 与正式构建一致：使用仓库内置的 ink 分支
		ink: resolve('source/vendor/ink/src/index.ts'),
	},
	plugins: [stubPlugin],
	minify: false,
	sourcemap: true,
	logLevel: 'error',
};

// watch 模式：由 tasks.json / 命令行传 --watch 触发，源码变更后自动重新打包
const isWatch = process.argv.includes('--watch');

if (isWatch) {
	// 首次构建并复制静态资源
	copyAssets();
	const ctx = await esbuild.context({
		...buildOptions,
		plugins: [
			...buildOptions.plugins,
			{
				// 每轮增量构建完成后输出提示，便于在任务输出面板确认是否打包成功
				name: 'watch-log',
				setup(build) {
					build.onEnd(result => {
						if (result.errors.length > 0) {
							console.error(`✗ 打包失败：${result.errors.length} 个错误`);
						} else {
							console.log(
								`✓ [${new Date().toLocaleTimeString()}] 已重新打包 → bundle/cli.mjs`,
							);
						}
					});
				},
			},
		],
	});
	await ctx.watch();
	console.log('👀 监听源码变更中…（Ctrl+C 停止；改动后需重启调试进程）');
} else {
	const start = Date.now();
	await esbuild.build(buildOptions);
	copyAssets();
	console.log(`✓ Dev bundle 完成，耗时 ${Date.now() - start} ms → bundle/cli.mjs`);
}
