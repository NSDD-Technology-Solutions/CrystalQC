'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('electron');
const { version } = require('./package.json');

if (process.platform !== 'win32') throw new Error('Run packaging on Windows for the portable Windows build.');
const destination = path.join(__dirname, 'dist', `CrystalQC-${version}-win-${process.arch}`);
fs.mkdirSync(path.dirname(destination), { recursive: true });
fs.mkdirSync(destination); // Keep any existing build intact.
fs.cpSync(path.dirname(runtime), destination, { recursive: true });
fs.renameSync(path.join(destination, path.basename(runtime)), path.join(destination, 'CrystalQC.exe'));
const app = path.join(destination, 'resources', 'app');
fs.mkdirSync(app, { recursive: true });
for (const name of ['package.json', 'main.js', 'preload.js', 'psi.js', 'psi-checks.js', 'rsi.js', 'index.html', 'renderer.js', 'style.css', 'crackey.png']) {
  fs.copyFileSync(path.join(__dirname, name), path.join(app, name));
}
fs.cpSync(path.join(__dirname, 'procedures'), path.join(app, 'procedures'), { recursive: true });
for (const dependency of ['saxes', 'xmlchars']) {
  fs.cpSync(path.join(__dirname, 'node_modules', dependency), path.join(app, 'node_modules', dependency), { recursive: true });
}
for (const name of ['Start-CrystalQC.cmd', 'changelog.txt']) {
  fs.copyFileSync(path.join(__dirname, name), path.join(destination, name));
}
console.log(destination);
