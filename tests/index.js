// `node --test tests/` 的目录入口。
//
// Node ≥21 把 `--test` 的位置参数当 glob 而不是目录（Node 20 及更早才递归扫目录），
// 于是 `node --test tests/` 会去执行 `tests` 这个目录、报 MODULE_NOT_FOUND。
// 这里显式导入全部用例：老版本 Node 按命名规则递归时不会选中本文件（它不是 test
// 文件），新版本把目录当模块执行时由它加载用例，两边都只跑一遍。
//
// 也可以直接用 glob：node --test 'tests/**/*.test.mjs'
/*
 * 由目录自动发现，不再硬编码清单：新增用例文件时不需要回来改这里，
 * 也就不会静默漏跑。`tests/index.js` 自己不是 `*.test.mjs`，不会被选中。
 */
import { readdir } from 'node:fs/promises'

const here = new URL('./', import.meta.url)
const files = (await readdir(here)).filter(name => name.endsWith('.test.mjs')).sort()
for (const name of files) await import(new URL(name, here).href)
