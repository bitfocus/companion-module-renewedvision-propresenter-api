const assert = require('node:assert/strict')
const { test } = require('node:test')
const Module = require('node:module')
const http = require('node:http')

// Load the real module class against a minimal fake Companion base (no IPC, no MIDI devices).
const statusLog = []
const logLines = []
const originalLoad = Module._load
let ModuleInstance
Module._load = function (id, ...args) {
	if (id === '@companion-module/base') {
		return {
			...originalLoad.call(this, id, ...args),
			InstanceBase: class {
				constructor() {
					return new Proxy(this, {
						get: (target, prop) => (prop in target || typeof prop !== 'string' ? target[prop] : () => undefined),
					})
				}
				log(level, message) {
					logLines.push(`${level}: ${message}`)
				}
				updateStatus(status) {
					statusLog.push({ status, at: Date.now() })
				}
			},
			runEntrypoint: (constructor) => {
				ModuleInstance = constructor
			},
		}
	}
	if (id === '@julusian/midi' || id === '@julusian/midi/lazy')
		return {
			Input: class {
				on() {}
				removeListener() {}
				isPortOpen() {
					return false
				}
			},
		}
	return originalLoad.call(this, id, ...args)
}
try {
	require('../dist/main.js')
} finally {
	Module._load = originalLoad
}

// Fake ProPresenter: chunked status stream + REST endpoints. The active playlist's items request answers "ok" but
// without an `items` array - the shape reported with some Planning Center playlists (#90, #99, #100).
function startFakeProPresenter() {
	const state = { sendStatus: true, statusResponses: new Set() }
	const server = http.createServer((req, res) => {
		if (req.method === 'POST' && req.url === '/v1/status/updates') {
			res.writeHead(200, { 'Content-Type': 'application/json' })
			state.statusResponses.add(res)
			const send = (obj) => res.write(JSON.stringify(obj) + '\r\n\r\n')
			send({ url: 'timer/system_time', data: Math.floor(Date.now() / 1000) })
			send({
				url: 'playlist/active',
				data: { presentation: { playlist: { name: 'PCO', index: 0, uuid: 'pco-1' }, item: null }, announcements: null },
			})
			const tick = setInterval(() => {
				if (state.sendStatus) send({ url: 'timer/system_time', data: Math.floor(Date.now() / 1000) })
			}, 500)
			res.on('close', () => clearInterval(tick))
			return
		}
		res.writeHead(200, { 'Content-Type': 'application/json' })
		if (req.url === '/v1/playlist/pco-1') return res.end(JSON.stringify({ id: { uuid: 'pco-1' } })) // no items!
		if (req.url === '/version')
			return res.end(JSON.stringify({ name: 'Fake', platform: 'test', os_version: '1', host_description: 'Fake 21.3' }))
		return res.end('[]')
	})
	return new Promise((resolve) =>
		server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }))
	)
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test(
	'unexpected ProPresenter data does not crash the module, and a silent connection is detected',
	{ timeout: 40000 },
	async () => {
		const rejections = []
		const onRejection = (reason) => rejections.push(reason)
		process.on('unhandledRejection', onRejection)
		const { server, state, port } = await startFakeProPresenter()
		const instance = new ModuleInstance({})
		try {
			await instance.init({
				host: '127.0.0.1',
				port,
				timeout: 1000,
				custom_timer_format_string: 'mm:ss',
				exta_debug_logs: false,
				enable_midi_button_pusher: false,
				virtual_midi_port_name: '',
				midi_port_dropdown: 'virtual',
				midi_base_page: 1,
				companion_port: 8000,
				suppress_active_presentation_change_warning: false,
				recover_from_unexpected_responses: false,
			})
			await wait(3000)
			assert.deepEqual(
				rejections.map((r) => String(r)),
				[],
				'status callbacks must not produce unhandled rejections (they crash/restart the module)'
			)
			assert.equal(statusLog.at(-1)?.status, 'ok')

			// ProPresenter goes silent but keeps the TCP connection open (frozen app / dropped network)
			state.sendStatus = false
			const silentSince = Date.now()
			await wait(12000)
			const failure = statusLog.find((s) => s.at > silentSince && s.status === 'connection_failure')
			assert.ok(failure, 'watchdog should report connection_failure after ~10s without status updates')

			// Updates resume -> back to ok
			state.sendStatus = true
			await wait(1500)
			assert.equal(statusLog.at(-1)?.status, 'ok')
			assert.equal(rejections.length, 0)
		} finally {
			process.removeListener('unhandledRejection', onRejection)
			await instance.destroy()
			for (const res of state.statusResponses) res.destroy()
			server.close()
		}
	}
)
