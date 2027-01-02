// Test app of the desktop trial, Electron. Every input that it gets goes as a line into a file.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const file = path.join(process.env.DESK_OUT, 'electron.jsonl')
const log = (event, more = {}) => fs.appendFileSync(file, `${JSON.stringify({ event, at: Date.now(), ...more })}\n`)
ipcMain.on('trial', (_, { event, ...more }) => log(event, more))
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 500, height: 420, x: 640, y: 40, title: 'Trial Electron', webPreferences: { preload: path.join(__dirname, 'preload.js') } })
  window.webContents.on('did-finish-load', () => log('ready', { isSandboxed: !process.argv.includes('--no-sandbox') }))
  window.loadFile('index.html')
})
