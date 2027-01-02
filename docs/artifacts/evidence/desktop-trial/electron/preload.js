const { ipcRenderer } = require('electron')
window.addEventListener('DOMContentLoaded', () => {
  document.querySelector('button').addEventListener('click', (event) => ipcRenderer.send('trial', { event: 'click', isTrusted: event.isTrusted }))
  document.querySelector('input').addEventListener('input', (event) => ipcRenderer.send('trial', { event: 'text', value: event.target.value }))
})
