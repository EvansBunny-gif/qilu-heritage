import {mkdirSync,copyFileSync,cpSync,readdirSync,writeFileSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
const out = path => join(process.argv[2] || 'dist', path)
const alva='vendor/AlvaAR/examples/public/assets/alva_ar.js'
if(createHash('sha256').update(readFileSync(alva)).digest('hex')!=='94e95644869c899ee89608f1b812a9df0ef13eb8b34df008ec518fea1643f779') throw Error('AlvaAR 文件校验失败')
mkdirSync(out('vendor'),{recursive:true})
// 同一份构建支持根站点及 GitHub Pages 的仓库目录。
mkdirSync(out('ar-lab'),{recursive:true})
const home = readFileSync(out('index.html'),'utf8')
writeFileSync(out('ar-lab/index.html'),home.replace('<html lang="zh-CN">','<html lang="zh-CN"><base href="../">'))
writeFileSync(out('.nojekyll'),'')
copyFileSync(alva,out('vendor/alva_ar.js'))
writeFileSync(out('NOTICE.txt'),readFileSync('vendor/NOTICE.txt','utf8').replace(/M06(?:-S\d+)?/g,'M06-S8')
  + '\n设计参考：Copyright 2022 8th Wall, Inc. A-Frame: Tap to Place Ground（MIT）。本包使用 Three.js 等价实现。\n'
  + 'https://github.com/8thwall/aframe-world-effects-example/tree/582b28a94182f0243346f1c22df4b49091dbf2ad\n'
  + '虚拟地面点击组件改编自 src/tap-place.js，许可见 source/ar/8thwall-LICENSE.txt。\n')
cpSync('vendor/AlvaAR/src',out('source/AlvaAR/src'),{recursive:true})
for(const name of ['README.md','LICENSE']) copyFileSync('vendor/AlvaAR/'+name,out('source/AlvaAR/'+name))
copyFileSync('node_modules/three/LICENSE',out('source/three-LICENSE.txt'))
for(const name of ['lab.js','pose.mjs','index.html','package-lock.json','package-lab.mjs']) copyFileSync(name,out('source/'+name))
cpSync('ar',out('source/ar'),{recursive:true,filter:path=>!path.endsWith('.test.mjs')})
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
manifest.scripts = { build: manifest.scripts['build:lab'] ?? manifest.scripts.build }
writeFileSync(out('source/package.json'), JSON.stringify(manifest, null, 2) + '\n')
writeFileSync(out('source/files.txt'),readdirSync(out('source'),{recursive:true}).join('\n').replaceAll('\\','/'))
writeFileSync(out('_headers'),`/*
  Permissions-Policy: camera=(self), microphone=()
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
/source/*
  Content-Type: text/plain; charset=utf-8
`)
