import {mkdirSync,copyFileSync,cpSync,readdirSync,writeFileSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
const alva='vendor/AlvaAR/examples/public/assets/alva_ar.js'
if(createHash('sha256').update(readFileSync(alva)).digest('hex')!=='94e95644869c899ee89608f1b812a9df0ef13eb8b34df008ec518fea1643f779') throw Error('AlvaAR 文件校验失败')
mkdirSync('dist/vendor',{recursive:true})
// 同一份构建支持根站点及 GitHub Pages 的仓库目录。
mkdirSync('dist/ar-lab',{recursive:true})
const home = readFileSync('dist/index.html','utf8')
writeFileSync('dist/ar-lab/index.html',home.replace('<html lang="zh-CN">','<html lang="zh-CN"><base href="../">'))
writeFileSync('dist/.nojekyll','')
copyFileSync(alva,'dist/vendor/alva_ar.js')
writeFileSync('dist/NOTICE.txt',readFileSync('vendor/NOTICE.txt','utf8').replace(/M06(?:-S[123])?/g,'M06-S5'))
cpSync('vendor/AlvaAR/src','dist/source/AlvaAR/src',{recursive:true})
for(const name of ['README.md','LICENSE']) copyFileSync('vendor/AlvaAR/'+name,'dist/source/AlvaAR/'+name)
copyFileSync('node_modules/three/LICENSE','dist/source/three-LICENSE.txt')
for(const name of ['lab.js','frames.mjs','pose.mjs','anchor.mjs','index.html','package-lock.json','package-lab.mjs']) copyFileSync(name,'dist/source/'+name)
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
manifest.scripts = { build: manifest.scripts['build:lab'] ?? manifest.scripts.build }
writeFileSync('dist/source/package.json', JSON.stringify(manifest, null, 2) + '\n')
writeFileSync('dist/source/files.txt',readdirSync('dist/source',{recursive:true}).join('\n').replaceAll('\\','/'))
writeFileSync('dist/_headers',`/*
  Permissions-Policy: camera=(self), microphone=()
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
/source/*
  Content-Type: text/plain; charset=utf-8
`)
