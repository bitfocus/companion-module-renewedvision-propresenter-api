// Warning: Use SetVariableValues() to set all variable values instead of this.setVariableValues() - this is so the module can track the value of all variables and restore those values when redefining variables defs at runtime!

import { InstanceBase, runEntrypoint, InstanceStatus, CompanionInputFieldTextInput } from '@companion-module/base'
import { GetActions } from './actions'
import { DeviceConfig, GetConfigFields } from './config'
import { GetPresets } from './presets'
import { ProPresenter, StatusUpdateJSON, RequestAndResponseJSONValue } from 'renewedvision-propresenter'
import { GetVariableDefinitions, ResetVariablesFromLocalCache, SetVariableValues } from './variables' // This modules uses SetVariableValues(this, CompanionVariableValues) function as an override for ModuleInstance.setVariableValues() that must be used in order to capture and cache all variable values (which are later used to reset variable values when we add new vars by re-defining all vars)
import {
	ProPresenterStateStore,
	ProMessage,
	timestampToSeconds,
	secondsToTimestamp,
	ProPresentationArrangement,
} from './utils'
import { GetFeedbacks } from './feedbacks'
import { Input } from '@julusian/midi/lazy'

// propresenterStateStore (defined in utils.ts) is used to locally cache various state data of ProPresenter that are used to build dynamic Actions and Variables which "know" about the current state of ProPresenter.
const emptyPropresenterStateStore: ProPresenterStateStore = {
	proTransportLayersStatus: {
		presentation: false,
		announcement: false,
		audio: false,
	},
	proLayersStatus: {
		video_input: false,
		media: false,
		slide: false,
		announcements: false,
		props: false,
		messages: false,
		audio: false,
	},
	proScreensStatus: {
		audience: false,
		stage: false,
	},
	proGroups: [],
	proTimers: [],
	proProps: [],
	proMacros: [],
	stageScreensWithLayout: [],
	messageTokenInputs: [],
	looksChoices: [],
	macroChoices: [],
	propChoices: [],
	videoInputChoices: [],
	timerChoices: [],
	stageScreenChoices: [],
	stageScreenLayoutChoices: [],
	messageChoices: [],
	clearGroupChoices: [],
	activeLookID: {
		uuid: '',
		name: '',
		index: -1,
	},
	stageMessage: '',
	activePresentationData: null,
}

// If no status update (ProPresenter sends timer/system_time every second) arrives for this long while the status
// connection is "connected", the watchdog flags the connection as lost.
const STATUS_STALE_TIMEOUT_MS = 10000

class ModuleInstance extends InstanceBase<DeviceConfig> {
	public midi_input?: Input // Set up a new Midi input. This will be used to listen for MIDI messages (Note-On messages) that will be used to trigger Companion buttons.
	public midi_available: boolean = true // This will be set to false if the Midi input fails to initialise (e.g. on some computers that don't have MIDI drivers installed)

	constructor(internal: unknown) {
		super(internal)
		try {
			this.midi_input = new Input()
		} catch (error) {
			this.midi_available = false
			console.log('Error creating Midi input: ' + error)
		}
	}

	public config: DeviceConfig = {
		ProPresenter: null,
		host: '',
		port: 1025,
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
	}

	// ProPresenter API module - handles API communication with ProPresenter through convenience methods
	public ProPresenter: any

	// Start with empty state
	public propresenterStateStore: ProPresenterStateStore = emptyPropresenterStateStore

	// Private variables
	private lastSetActionDefinitionsTime: number = 0 // A timestamp (in ms since epoch) of the last time that setActionDefinitions() was called (0 means not yet called)
	private setActionDefinitionsTimeoutId: ReturnType<typeof setTimeout> | null = null
	private lastSetVariableDefinitionsTime: number = 0 // A timestamp (in ms since epoch) of the last time that setVariableDefinitions() was called (0 means not yet called)
	private setVariableDefinitionsTimeoutId: ReturnType<typeof setTimeout> | null = null
	private lastSetFeedbackDefinitionsTime: number = 0 // A timestamp (in ms since epoch) of the last time that setFeedbackDefinitions() was called (0 means not yet called)
	private setFeedbackDefinitionsTimeoutId: ReturnType<typeof setTimeout> | null = null
	private timeSinceLastStatusUpdateIntervalId: ReturnType<typeof setInterval> | null = null
	private videoInputsAndGroupsPollIntervalId: ReturnType<typeof setInterval> | null = null
	private timeOfLastStatusUpdate: number = 0 // A timestamp (in ms since epoch) of the last time that ProPresenter sent a timer/system_time status update.
	private timeOfLastOkStatusFromSystemTime: number = 0 // Throttles updateStatus(Ok) from systemTimeUpdated (kept separate from timeOfLastStatusUpdate so the watchdog variable stays accurate)
	private statusConnectionIsConnected: boolean = false // Tracks the persistent status connection (used to pause polling and arm the stale-connection watchdog)
	private statusConnectionStale: boolean = false // Set by the watchdog when no status update has arrived for STATUS_STALE_TIMEOUT_MS while "connected"
	private connectedHandlerRun: number = 0 // Incremented for each statusConnectionConnected; an older (superseded) run stops early
	private videoInputsAndGroupsPollInFlight: boolean = false // Prevents overlapping polls when ProPresenter responds slowly
	private activePresentationUpdateSeq: number = 0 // Used to discard out-of-order results in activePresentationUpdated
	public lastVideoInputJSON: string = '' // Used for checking if video inputs has changed each time it's polled (TODO: consider removing one day when api supports chunked /v1/video_inputs and "everyone" is running versions that support it)
	public lastGlobalGroupsJSON: string = '' // Used for checking if global groups have changed each time it's polled (TODO: consider removing one day when api supports chunked /v1/groups and "everyone" is running versions that support it)

	private readonly handleMidiMessage = async (deltaTime: number, message: number[]) => {
		const midiMessageChannel: number = message[0] & 0x0f
		const midiMessageIsNoteon: boolean = (message[0] & 0x90) == 0x90
		const midiMessageNote: number = message[1]
		let midiMessageVelocity: number = message[2]

		this.log(
			'debug',
			`MIDI Message: Midi Channel: ${midiMessageChannel}, Is Note On?: ${midiMessageIsNoteon}, Note: ${midiMessageNote}, Velocity: ${midiMessageVelocity}, Delta Time: ${deltaTime}`
		)

		// api/location/<page>/<row>/<column>/press
		// page = channel + config.midi_base_page
		// row = note
		// column = velocity

		// Note: NoteOn with velocity = 0 is interpreted/sent as Note Off (and when sent from Pro it seems to be sent with non-zero velocity).
		// Therefore, this module will use a workaround where any NoteOff message will set the midiMessageVelocity to 0 to allow ProPresenter users a simple way to press buttons in Column 0 - while channel and note are still mapped to page and row.
		if (!midiMessageIsNoteon) midiMessageVelocity = 0

		const buttonPressURL = `http://127.0.0.1:${this.config.companion_port}/api/location/${
			midiMessageChannel + this.config.midi_base_page
		}/${midiMessageNote}/${midiMessageVelocity}/press`
		this.log('debug', 'Sending button press HTTP request to: ' + buttonPressURL)

		fetch(buttonPressURL, {
			signal: AbortSignal.timeout(2000),
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
			},
		})
			.then((response) => {
				this.log('debug', 'Button press response: ' + response.status + ': ' + response.statusText)
			})
			.catch((error) => {
				this.log('error', 'Error fetching ' + buttonPressURL + '. ' + error)
			})
	}

	// Opt-in, temporary workaround (see 'recover_from_unexpected_responses' config option): if enabled, an unexpected/malformed
	// response from ProPresenter that would otherwise crash (and auto-restart) the module is instead logged and swallowed here.
	// Deliberately loud/actionable so enabling this doesn't quietly hide the underlying bug - it should still get reported and fixed.
	private readonly unhandledRejectionHandler = (reason: unknown) => {
		this.log(
			'error',
			'Recovered from an unexpected error (likely an unexpected ProPresenter response) instead of crashing: ' +
				(reason instanceof Error ? reason.stack : reason) +
				'\nPlease report this on GitHub with the log above - this workaround should be turned off once a fix ships.'
		)
	}

	private readonly uncaughtExceptionHandler = (error: Error) => {
		this.log('error', 'Uncaught exception (module will restart): ' + error.stack)
		process.exit(1)
	}

	// Wraps a status/event callback so that (a) a throw or rejected promise is logged instead of becoming an
	// unhandledRejection that kills (and restarts) the whole module process, and (b) callbacks from a superseded
	// ProPresenter instance (after host/port/timeout changed) are ignored instead of overwriting current state.
	private guardCallback<T extends unknown[]>(
		name: string,
		owner: unknown,
		callback: (...args: T) => unknown
	): (...args: T) => void {
		return (...args: T) => {
			if (owner !== this.ProPresenter) return // Stale instance - ignore
			const logError = (error: unknown) => {
				this.log(
					'error',
					`Error in ${name} (ignored, module keeps running): ` + (error instanceof Error ? error.stack : String(error))
				)
			}
			try {
				const result = callback(...args)
				if (result instanceof Promise) result.catch(logError)
			} catch (error) {
				logError(error)
			}
		}
	}

	public async init(config: DeviceConfig): Promise<void> {
		this.log('debug', 'Midi input: ' + JSON.stringify(this.midi_input)) // This will show the Midi input object in the debug log (Logged in case some computers fail to create one)

		// Always log a clear message for an uncaughtException before letting the module crash and restart as normal.
		// Unlike unhandledRejection, resuming after uncaughtException is unsafe (the exception may have interrupted
		// something mid-operation) - so this is not gated by config and does not attempt to swallow/recover.
		process.removeListener('uncaughtException', this.uncaughtExceptionHandler)
		process.on('uncaughtException', this.uncaughtExceptionHandler)

		this.updateStatus(InstanceStatus.Connecting) // The ProPresenter object will be used to establish a persistant status feedback connection later and update the InstanceStatus within configUpdated() below
		await this.configUpdated(config)
	}
	// When module gets deleted
	public async destroy() {
		this.log('debug', 'Module destroy()')

		// Clear timers (even though, they self-clear in timer callback, the module might be destroyed during the delay time before the callback has run)
		if (this.setActionDefinitionsTimeoutId) {
			clearTimeout(this.setActionDefinitionsTimeoutId)
			this.setActionDefinitionsTimeoutId = null
		}
		if (this.setVariableDefinitionsTimeoutId) {
			clearTimeout(this.setVariableDefinitionsTimeoutId)
			this.setVariableDefinitionsTimeoutId = null
		}
		if (this.setFeedbackDefinitionsTimeoutId) {
			clearTimeout(this.setFeedbackDefinitionsTimeoutId)
			this.setFeedbackDefinitionsTimeoutId = null
		}
		if (this.timeSinceLastStatusUpdateIntervalId) {
			clearInterval(this.timeSinceLastStatusUpdateIntervalId)
			this.timeSinceLastStatusUpdateIntervalId = null
		}
		if (this.videoInputsAndGroupsPollIntervalId) {
			clearInterval(this.videoInputsAndGroupsPollIntervalId)
			this.videoInputsAndGroupsPollIntervalId = null
		}

		if (this.midi_input) {
			this.midi_input.removeListener('message', this.handleMidiMessage)
		}

		// Clear any open MIDI port
		if (this.midi_input?.isPortOpen()) {
			this.log('debug', 'Closing Midi port')
			this.midi_input.closePort()
		}

		process.removeListener('unhandledRejection', this.unhandledRejectionHandler)
		process.removeListener('uncaughtException', this.uncaughtExceptionHandler)

		// Detach from the ProPresenter instance so its (library-owned) retry loop can no longer drive this module
		if (this.ProPresenter) {
			this.ProPresenter.removeAllListeners?.()
			this.ProPresenter = null
		}
		this.statusConnectionIsConnected = false
	}

	public async configUpdated(config: DeviceConfig) {
		this.log('info', 'Module Config: ' + JSON.stringify(config))

		// Ensure midi_base_page is at least 1 - As older module versions without this config will default to 0.
		if (!config.midi_base_page || config.midi_base_page <= 0) config.midi_base_page = 1

		this.config = config

		// Toggle the opt-in unhandledRejection recovery workaround to match current config (see 'recover_from_unexpected_responses')
		process.removeListener('unhandledRejection', this.unhandledRejectionHandler)
		if (this.config.recover_from_unexpected_responses) {
			process.on('unhandledRejection', this.unhandledRejectionHandler)
		}

		// Configure a callback for MIDI input messages
		if (this.midi_available && this.midi_input) {
			this.midi_input.removeListener('message', this.handleMidiMessage)
			this.midi_input.on('message', this.handleMidiMessage)
		}

		// Close midi port (if open)
		if (this.midi_available && this.midi_input?.isPortOpen()) {
			this.log('debug', 'Closing Midi port')
			this.midi_input.closePort()
		}

		// Get MIDI port configs
		const virtual_midi_port_name: string = this.config.virtual_midi_port_name
		const midi_port_name: string = this.config.midi_port_dropdown

		// Connect to configured MIDI (virtual) port (if enabled in config)
		if (this.midi_available && this.config.enable_midi_button_pusher) {
			try {
				if (midi_port_name == 'virtual') {
					this.log('debug', 'Connecting virtual_midi_port_name: ' + virtual_midi_port_name)
					this.midi_input?.openVirtualPort(virtual_midi_port_name)
				} else {
					this.log('debug', 'Connecting midi_port_name: ' + midi_port_name)
					this.midi_input?.openPortByName(midi_port_name)
				}
			} catch (error) {
				let message = 'Unknown Error'
				if (error instanceof Error) message = error.message
				this.log('error', 'Error connecting midi port: ' + message)
			}
		} else {
			this.log('debug', 'MIDI button pusher disabled')
		}

		if (this.config.host === '' || this.config.host === undefined) {
			this.log('info', 'Please fill in IP address and hit save')
		} else {
			// Only (re)create the connection when the actual connection target changed (or this is the first time) -
			// NOT on every config save (eg toggling MIDI or debug-log settings, which have nothing to do with the
			// connection). This matters because calling registerCallbacksForStatusUpdates() more than once on the
			// SAME ProPresenter instance is NOT safe with the current library implementation: each call spins up its
			// own independent, self-perpetuating retry loop (a local setTimeout(connectAndStartProcessing, 2000) chain)
			// that is never torn down - even after that call's own connection gets aborted by a later call, the
			// orphaned retry loop wakes up ~2s later, aborts whatever connection is *currently* active (via the shared,
			// instance-level AbortController), and starts another one of its own. Repeated calls pile these loops up,
			// and they fight each other for the connection indefinitely - observed directly as a rapid connect/error/
			// retry flood after toggling unrelated config a few times in a row, not just duplicate logging.
			// So: always construct a genuinely new instance (its retry-loop lineage started exactly once) whenever the
			// connection target actually changes, and skip this block entirely otherwise. This still leaves an old
			// instance's connection running harmlessly in the (now rare) case host/port/timeout really do change
			// mid-session - a real fix for that needs a public stop()/destroy() on the library itself.
			const connectionSettingsChanged =
				!this.ProPresenter ||
				this.ProPresenter.hostOrIp !== this.config.host ||
				this.ProPresenter.port !== this.config.port ||
				this.ProPresenter.timeout !== this.config.timeout

			if (connectionSettingsChanged) {
				// Detach the previous instance (if any): its retry loop keeps running inside the library, but all of its
				// callbacks/events are ignored from now on (see guardCallback)
				if (this.ProPresenter) {
					this.ProPresenter.removeAllListeners?.()
				}
				this.statusConnectionIsConnected = false
				const proPresenter = new ProPresenter(this.config.host, this.config.port, this.config.timeout) // This object is our "API manager" that handles all the network calls for us
				this.ProPresenter = proPresenter

				// Status callbacks - each wrapped so an unexpected response can't crash the module (see guardCallback)
				const statusCallbacks: { [endpoint: string]: (statusJSONObject: StatusUpdateJSON) => unknown } = {
					'status/slide': this.statusSlideUpdated,
					timers: this.timersUpdate,
					'timers/current': this.timersCurrentUpdated,
					'presentation/slide_index': this.presentationSlideIndexUpdate,
					'announcement/slide_index': this.announcementSlideIndexUpdated,
					'playlist/active': this.activePlaylistUpdated,
					'playlist/focused': this.focusedPlaylistUpdated,
					'presentation/focused': this.focusedPresentationUpdated,
					'presentation/active': this.activePresentationUpdated, // The doco for /v1/status/updates mentions presentation/current as a permitted streaming endpoint - but it's a hyperlink that actually links to presentation/active (I tested and either works - but I'm using the one that is linked to).
					'look/current': this.activeLookUpdated,
					looks: this.looksUpdated,
					macros: this.macrosUpdated,
					props: this.propsUpdated,
					'stage/layout_map': this.stageScreensUpdated,
					'stage/layouts': this.stageScreenLayoutsUpdated,
					'stage/message': this.stageMessageUpdated,
					messages: this.messagesUpdated,
					'status/audience_screens': this.screenStatusUpdated,
					'status/stage_screens': this.screenStatusUpdated,
					'status/layers': this.layersStatusUpdated,
					'timer/video_countdown': this.videoCountdownTimerUpdated,
					'transport/presentation/current': this.transportLayerUpdated,
					'transport/announcement/current': this.transportLayerUpdated,
					'transport/audio/current': this.transportLayerUpdated,
					'transport/audio/time': this.transportAudioTime,
					'timer/system_time': this.systemTimeUpdated,
					'capture/status': this.captureStatusUpdated,
				}
				const guardedStatusCallbacks: { [endpoint: string]: (statusJSONObject: StatusUpdateJSON) => void } = {}
				for (const [endpoint, callback] of Object.entries(statusCallbacks)) {
					guardedStatusCallbacks[endpoint] = this.guardCallback(`status callback '${endpoint}'`, proPresenter, callback)
				}

				// Register callbacks for live updates to various status'
				proPresenter.registerCallbacksForStatusUpdates(guardedStatusCallbacks, 2000)

				// This is a freshly constructed instance, so it's guaranteed to have no listeners yet - no need to
				// removeListener() first (unlike the MIDI input listener above, this object is never reused).
				proPresenter.on(
					'requestNotOK',
					this.guardCallback('requestNotOK', proPresenter, this.handleProPresenterRequestNotOK)
				)
				proPresenter.on(
					'statusConnectionDisconnected',
					this.guardCallback(
						'statusConnectionDisconnected',
						proPresenter,
						this.handleProPresenterStatusConnectionDisconnected
					)
				)
				proPresenter.on(
					'statusConnectionError',
					this.guardCallback('statusConnectionError', proPresenter, this.handleProPresenterStatusConnectionError)
				)
				proPresenter.on(
					'statusConnectionConnected',
					this.guardCallback(
						'statusConnectionConnected',
						proPresenter,
						this.handleProPresenterStatusConnectionConnected
					)
				)
			}

			this.initVariables() // Define the static "base" variables and dynamic variables based on ProPresenter state. (This function will be called many more times as the module gathers status data from ProPresenter and also get status updates)
		}
	}

	private readonly handleProPresenterRequestNotOK = (
		requestAndResponseJSON: RequestAndResponseJSONValue,
		options: any
	) => {
		this.log(
			'error',
			'Request Error: ' +
				requestAndResponseJSON.status +
				'. ' +
				requestAndResponseJSON.data +
				'. Called: ' +
				requestAndResponseJSON.path +
				' with options: ' +
				JSON.stringify(options)
		)

		if (this.config.suppress_active_presentation_change_warning) {
			//Don't show a warning when next/previous slide in a presentation is triggered but there is none
			if (requestAndResponseJSON.path == '/v1/presentation/active/next/trigger') return
			if (requestAndResponseJSON.path == '/v1/presentation/active/previous/trigger') return
		}
		this.updateStatus(InstanceStatus.UnknownWarning)
	}

	// Update status of module, based on the ProPresenter object's persistent status connection (The ProPresenter object will emit Connected/Disconnected/Error messages about the status connection)
	private readonly handleProPresenterStatusConnectionDisconnected = () => {
		this.statusConnectionIsConnected = false
		this.updateStatus(InstanceStatus.Disconnected)
	}

	// Update status of module, based on the ProPresenter object's persistent status connection (The ProPresenter object will emit Connected/Disconnected/Error messages about the status connection)
	private readonly handleProPresenterStatusConnectionError = () => {
		this.statusConnectionIsConnected = false
		this.updateStatus(InstanceStatus.UnknownError)
	}

	private readonly handleProPresenterStatusConnectionConnected = async () => {
		// Update status of module, based on the ProPresenter object's persistent status connection (The ProPresenter object will emit Connected/Disconnected/Error messages about the status connection)
		this.updateStatus(InstanceStatus.Ok)
		this.statusConnectionIsConnected = true
		this.statusConnectionStale = false
		this.timeOfLastStatusUpdate = Date.now() // Give the watchdog a fresh baseline for this connection

		// If the connection flaps, a newer run of this handler supersedes an older one that is still awaiting requests
		const thisRun = ++this.connectedHandlerRun
		const superseded = () => thisRun !== this.connectedHandlerRun

		// Before calling initVariables(), calls setVariableDefinitions(), first make some requests to ProPresenter to get initial state that will be used for dynamic actions and variables
		this.log('debug', 'Query ProPresenter Initial State')

		// Get the timer definitions
		const timersResult: RequestAndResponseJSONValue = await this.ProPresenter.timersGet()
		// If we got an ok response, construct a statusJSONObject and call the callback for timersUpdate()
		if (timersResult.ok) {
			const timersJSONObject: StatusUpdateJSON = {
				url: 'timers',
				data: timersResult.data,
			}
			this.timersUpdate(timersJSONObject) // This will update the local cache state for the timer definitions & call initVariables() and initActions() - which are both rate limited and coalesced.
		}

		// Get version info (and update version based variables)
		const versionResult: RequestAndResponseJSONValue = await this.ProPresenter.version()
		if (versionResult.ok) {
			this.processIncommingData(versionResult) // This will update version based variables
		}

		// Get Clear Groups info
		const clearGroupsResult: RequestAndResponseJSONValue = await this.ProPresenter.clearGroupsGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for clearGroupsUpdated()
		if (clearGroupsResult.ok) {
			const clearGroupsJSONObject: StatusUpdateJSON = {
				url: 'clear/groups',
				data: clearGroupsResult.data,
			}
			this.clearGroupsUpdated(clearGroupsJSONObject) // This will update the local cache of available ClearGroups choices and then call initActions() - which is rate limited and coalesced.
		}

		// Get Looks info
		const looksResult: RequestAndResponseJSONValue = await this.ProPresenter.looksGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for looksUpdated()
		if (looksResult.ok) {
			const looksStatusJSONObject: StatusUpdateJSON = {
				url: 'looks',
				data: looksResult.data,
			}
			this.looksUpdated(looksStatusJSONObject) // This will update the local cache of available Look choices and then call initActions() - which is rate limited and coalesced.
		}

		// Get Macros info
		const macrosResult: RequestAndResponseJSONValue = await this.ProPresenter.marcosGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for macrosUpdated()
		if (macrosResult.ok) {
			const macrosStatusJSONObject: StatusUpdateJSON = {
				url: 'macros',
				data: macrosResult.data,
			}
			this.macrosUpdated(macrosStatusJSONObject) // This will update the local cache of available Macro choices and then call initActions() - which is rate limited and coalesced.
		}

		// Get Props info
		const propsResult: RequestAndResponseJSONValue = await this.ProPresenter.propsGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for propsUpdated()
		if (propsResult.ok) {
			const propsStatusJSONObject: StatusUpdateJSON = {
				url: 'props',
				data: propsResult.data,
			}
			this.propsUpdated(propsStatusJSONObject) // This will update the local cache of available Prop choices and then call initActions() - which is rate limited and coalesced.
		}

		// Get Global Groups
		const globalGroupsResult: RequestAndResponseJSONValue = await this.ProPresenter.groupsGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for globalGroupsUpdated()
		if (globalGroupsResult.ok) {
			const globalGroupsStatusJSONObject: StatusUpdateJSON = {
				url: 'groups',
				data: globalGroupsResult.data,
			}
			this.globalGroupsUpdated(globalGroupsStatusJSONObject) // This will update the local cache of available Group choices and then call initActions() - which is rate limited and coalesced.
		}

		// Get Video Inputs info
		const videoInputsResult: RequestAndResponseJSONValue = await this.ProPresenter.videoInputsGet()
		/// If we got an ok response, Construct a statusJSONObject and call the callback for videoInputsUpdated()
		if (videoInputsResult.ok) {
			const videoInputsStatusJSONObject: StatusUpdateJSON = {
				url: '/v1/video_inputs',
				data: videoInputsResult.data,
			}
			this.videoInputsUpdated(videoInputsStatusJSONObject) // This will update the local cache of available Video Input choices and then call initActions() - which is rate limited and coalesced.
		}

		// Get Messages info
		const messagesResult: RequestAndResponseJSONValue = await this.ProPresenter.messagesGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for messagesUpdated()
		if (messagesResult.ok) {
			const messagesStatusJSONObject: StatusUpdateJSON = {
				url: '/v1/messages',
				data: messagesResult.data,
			}
			this.messagesUpdated(messagesStatusJSONObject) // This will update the local cache of available Messages Tokens for messages
		}

		// Get audience screens status
		const audienceScreensStatusResult: RequestAndResponseJSONValue = await this.ProPresenter.statusAudienceScreensGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for screenStatusUpdated()
		if (audienceScreensStatusResult.ok) {
			const audienceScreensStatusJSONObject: StatusUpdateJSON = {
				url: '/v1/status/audience_screens',
				data: audienceScreensStatusResult.data,
			}
			this.screenStatusUpdated(audienceScreensStatusJSONObject)
		}

		// Get stage screens status
		const stageScreensResult: RequestAndResponseJSONValue = await this.ProPresenter.statusStageScreensGet()
		// If we got an ok response, Construct a statusJSONObject and call the callback for screenStatusUpdated()
		if (stageScreensResult.ok) {
			const stageScreensJSONObject: StatusUpdateJSON = {
				url: '/v1/status/stage_screens',
				data: stageScreensResult.data,
			}
			this.screenStatusUpdated(stageScreensJSONObject)
		}

		// Get Presentation layer transport status
		const transportPresentationLayerStatus: RequestAndResponseJSONValue =
			await this.ProPresenter.transportLayerCurrent('presentation')
		// If we got an ok response, Construct a statusJSONObject and call the callback for transportLayerUpdated()
		if (transportPresentationLayerStatus.ok) {
			const transportPresentationLayerStatusJSONObject: StatusUpdateJSON = {
				url: '/v1/transport/presentation/current',
				data: transportPresentationLayerStatus.data,
			}
			this.transportLayerUpdated(transportPresentationLayerStatusJSONObject)
		}

		// Get Announcement layer transport status
		const transportAnnouncementLayerStatus: RequestAndResponseJSONValue =
			await this.ProPresenter.transportLayerCurrent('announcement')
		// If we got an ok response, Construct a statusJSONObject and call the callback for transportLayerUpdated()
		if (transportAnnouncementLayerStatus.ok) {
			const transportAnnouncementLayerStatusJSONObject: StatusUpdateJSON = {
				url: '/v1/transport/announcement/current',
				data: transportAnnouncementLayerStatus.data,
			}
			this.transportLayerUpdated(transportAnnouncementLayerStatusJSONObject)
		}

		// Get Audio layer transport status
		const transportAudioLayerStatus: RequestAndResponseJSONValue =
			await this.ProPresenter.transportLayerCurrent('audio')
		// If we got an ok response, Construct a statusJSONObject and call the callback for transportLayerUpdated()
		if (transportAudioLayerStatus.ok) {
			const transportAudioLayerStatusJSONObject: StatusUpdateJSON = {
				url: '/v1/transport/audio/current',
				data: transportAudioLayerStatus.data,
			}
			this.transportLayerUpdated(transportAudioLayerStatusJSONObject)
		}

		if (superseded()) return // A newer connection has started its own initial-state query

		// We have gathered initial state required to set these up:
		this.initPresets()
		this.initFeedbacks()
		this.checkFeedbacks()

		// Watchdog function - checks each second to record total time since last status update in a variable. (Users can monitor this variable to know if the module is still connected to ProPresenter - it should be updated every second)
		if (this.timeSinceLastStatusUpdateIntervalId) {
			clearInterval(this.timeSinceLastStatusUpdateIntervalId)
		}
		this.timeSinceLastStatusUpdateIntervalId = setInterval(() => {
			const msSinceLastStatusUpdate = Date.now() - this.timeOfLastStatusUpdate
			SetVariableValues(this, { time_since_last_status_update: msSinceLastStatusUpdate / 1000 })

			// ProPresenter sends timer/system_time every second. If nothing arrives for a while although the status
			// connection is nominally "connected", the connection has silently died (eg network drop, ProPresenter
			// frozen, sleeping computer). The library has no read timeout after the first chunk, so it may not notice
			// for minutes - at least show the real state instead of a misleading green "Ok".
			if (
				this.statusConnectionIsConnected &&
				!this.statusConnectionStale &&
				msSinceLastStatusUpdate > STATUS_STALE_TIMEOUT_MS
			) {
				this.statusConnectionStale = true
				this.log(
					'warn',
					`No status update from ProPresenter for ${Math.round(msSinceLastStatusUpdate / 1000)}s - connection appears to be lost`
				)
				this.updateStatus(InstanceStatus.ConnectionFailure, 'No status updates from ProPresenter')
			}
		}, 1000)

		// TODO: consider removing one day when api supports chunked video_inputs and groups requests, and "everyone" is running versions that support it
		// Until then, poll video inputs and groups every 3 seconds and check if changed.  Only when they have changed, call the callback for videoInputsUpdated()
		if (this.videoInputsAndGroupsPollIntervalId) {
			clearInterval(this.videoInputsAndGroupsPollIntervalId)
		}
		this.videoInputsAndGroupsPollIntervalId = setInterval(() => {
			// Don't poll while disconnected, and don't pile up requests when ProPresenter responds slowly
			if (!this.statusConnectionIsConnected || this.statusConnectionStale || this.videoInputsAndGroupsPollInFlight)
				return
			this.videoInputsAndGroupsPollInFlight = true
			const proPresenter = this.ProPresenter
			const logPollError = (error: unknown) => this.log('debug', 'Polling video inputs/groups failed: ' + error)
			const videoInputsPoll = proPresenter.videoInputsGet().then((videoInputsResult: RequestAndResponseJSONValue) => {
				if (videoInputsResult.ok) {
					const currentVideoInputJSON: string = JSON.stringify(videoInputsResult.data)
					if (currentVideoInputJSON != this.lastVideoInputJSON) {
						// If the video_inputs have changed
						if (this.config.exta_debug_logs) {
							this.log('debug', 'Video Inputs Changed: ' + currentVideoInputJSON)
						}
						this.lastVideoInputJSON = currentVideoInputJSON // Update for comparing next time
						// Construct a statusJSONObject and call the callback for videoInputsUpdated()
						const videoInputsStatusJSONObject: StatusUpdateJSON = {
							url: '/v1/video_inputs',
							data: videoInputsResult.data,
						}
						this.videoInputsUpdated(videoInputsStatusJSONObject)
					}
				}
			})
			const groupsPoll = proPresenter.groupsGet().then((globalGroupsResult: RequestAndResponseJSONValue) => {
				if (globalGroupsResult.ok) {
					const currentGlobalGroupsJSON: string = JSON.stringify(globalGroupsResult.data)
					if (currentGlobalGroupsJSON != this.lastGlobalGroupsJSON) {
						// If the Global Groups have changed
						if (this.config.exta_debug_logs) {
							this.log('debug', 'Global Groups Changed: ' + currentGlobalGroupsJSON)
						}
						this.lastGlobalGroupsJSON = currentGlobalGroupsJSON // Update for comparing next time
						// Construct a statusJSONObject and call the callback for globalGroupsUpdated()
						const globaGroupsStatusJSONObject: StatusUpdateJSON = {
							url: '/v1/groups',
							data: globalGroupsResult.data,
						}
						this.globalGroupsUpdated(globaGroupsStatusJSONObject)
					}
				}
			})
			Promise.allSettled([videoInputsPoll.catch(logPollError), groupsPoll.catch(logPollError)]).finally(() => {
				this.videoInputsAndGroupsPollInFlight = false
			})
		}, 3000)
	}

	// ******************************************************************************************************************************
	// Status callbacks: Use arrow notation to create property functions that capture *this* instance of ModuleInstance class
	// ******************************************************************************************************************************

	// We get the system time sent every second from ProPresenter there is a live/working status connection.
	// Automatically update the module status to "OK" - but wait 5 seconds to give a bit more time for previous action errors to get user attention
	systemTimeUpdated = (statusJSONObject: StatusUpdateJSON) => {
		const now = Date.now()
		this.timeOfLastStatusUpdate = now // Always record the latest update, so time_since_last_status_update stays accurate (~0-1s while connected)
		if (this.statusConnectionStale) {
			// Updates are flowing again after the watchdog flagged the connection as lost
			this.statusConnectionStale = false
			this.log('info', 'Status updates from ProPresenter resumed')
			this.updateStatus(InstanceStatus.Ok)
			this.timeOfLastOkStatusFromSystemTime = now
		} else if (now - this.timeOfLastOkStatusFromSystemTime >= 5000) {
			this.updateStatus(InstanceStatus.Ok)
			this.timeOfLastOkStatusFromSystemTime = now
		}
		if (this.config.exta_debug_logs) {
			this.log('debug', 'System time: ' + statusJSONObject.data)
		}
	}

	statusSlideUpdated = (statusJSONObject: StatusUpdateJSON) => {
		if (this.config.exta_debug_logs) {
			this.log('debug', 'statusSlideUpdated: ' + JSON.stringify(statusJSONObject))
		}

		if (statusJSONObject.data) {
			// Make sure the response contains the expected data object

			// Optional extra logging that might be useful in future
			if (this.config.exta_debug_logs) {
				if (statusJSONObject.data.current == null) {
					this.log('debug', 'statusSlideUpdated: data.current is missing/null')
				}
				if (statusJSONObject.data.next == null) {
					this.log('debug', 'statusSlideUpdated: data.next is missing/null')
				}
			}

			SetVariableValues(this, {
				active_presentation_current_slide_text:
					statusJSONObject.data.current != null ? statusJSONObject.data.current.text : '',
				active_presentation_next_slide_text: statusJSONObject.data.next != null ? statusJSONObject.data.next.text : '',
				active_presentation_current_slide_notes:
					statusJSONObject.data.current != null ? statusJSONObject.data.current.notes : '',
				active_presentation_next_slide_notes:
					statusJSONObject.data.next != null ? statusJSONObject.data.next.notes : '',
				active_presentation_current_slide_imageuuid:
					statusJSONObject.data.current != null ? statusJSONObject.data.current.uuid : '',
				active_presentation_next_slide_imageuuid:
					statusJSONObject.data.next != null ? statusJSONObject.data.next.uuid : '',
			})
		} else {
			// statusSlideUpdated missing data object
			this.log('debug', 'statusSlideUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				active_presentation_current_slide_text: '',
				active_presentation_next_slide_text: '',
				active_presentation_current_slide_notes: '',
				active_presentation_next_slide_notes: '',
				active_presentation_current_slide_imageuuid: '',
				active_presentation_next_slide_imageuuid: '',
			})
		}
	}

	timersUpdate = (statusJSONObject: StatusUpdateJSON) => {
		// The definition of one or more timers has been updated/added - refresh variable definitions to ensure we have variable for each timer (rate limit refreshing variables since updates are sent with each keystroke during rename!)
		this.log('debug', 'Timer definitions updated: ' + JSON.stringify(statusJSONObject))

		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'timersUpdate: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}

		// Update localState with new timer definitions
		this.propresenterStateStore.proTimers = statusJSONObject.data.map(
			(timer: { id: { uuid: string; name: string; index: number } }) => ({
				id: { uuid: timer.id.uuid, name: timer.id.name, index: timer.id.index },
				time: '',
				varid: 'timer_' + timer.id.uuid.replace(/-/g, ''),
				state: 'stopped',
			})
		)

		// Update list of Timers in the dropdown choices format { id: string, label: string}
		this.propresenterStateStore.timerChoices = statusJSONObject.data.map(
			(timer: { id: { uuid: string; name: string } }) => ({ id: timer.id.uuid, label: timer.id.name })
		)
		// Update Actions and Feedbacks (both are rate limited)
		this.initActions()
		this.initFeedbacks()

		// Reset variable definitions (rate-limited)
		this.initVariables()

		if (this.config.exta_debug_logs) {
			this.log('debug', 'localstate.timers: ' + JSON.stringify(this.propresenterStateStore.proTimers))
		}
	}

	timersCurrentUpdated = (statusJSONObject: StatusUpdateJSON) => {
		// We have new values for one or more of the timers.
		if (this.config.exta_debug_logs) {
			this.log('debug', 'timersCurrentUpdated: ' + JSON.stringify(statusJSONObject))
		}

		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'timersCurrentUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}

		// Update all the dynamic timer var values (& timers_current_json)
		let newTimerValues = {}
		for (const timercurrent of statusJSONObject.data) {
			newTimerValues = {
				...newTimerValues,
				...{
					['timer_' + timercurrent.id.uuid.replace(/-/g, '')]: timercurrent.time,
					['timer_' + timercurrent.id.uuid.replace(/-/g, '') + '_seconds']: timestampToSeconds(timercurrent.time),
					['timer_' + timercurrent.id.uuid.replace(/-/g, '') + '_custom']: secondsToTimestamp(
						timestampToSeconds(timercurrent.time),
						this.config.custom_timer_format_string
					),
					['timer_' + timercurrent.id.uuid.replace(/-/g, '') + '_state']: timercurrent.state,
				},
			}
		}
		SetVariableValues(this, {
			// timers_current_json is the complete JSON response (so advanced users can use jsonpath() to extract/process what they want)
			timers_current_json: JSON.stringify(statusJSONObject.data),
			...newTimerValues,
		})

		// Update the .state and .time for each of the defined timers. // TODO: let's build a feedback based on time values - have to perform comparisons etc with hh:mm:ss format - for now, you can manually create this feedback with internal variable checks against timer (seconds) vars
		this.propresenterStateStore.proTimers = this.propresenterStateStore.proTimers.map((proTimer) => {
			const newTimer = statusJSONObject.data.find(
				(newTimer: { id: { uuid: string } }) => newTimer.id.uuid == proTimer.id.uuid
			)
			if (this.config.exta_debug_logs) {
				this.log('debug', 'newTimer: ' + JSON.stringify(newTimer))
			}
			return newTimer
				? { ...proTimer, state: newTimer.state, time: newTimer.time } // Update the 'state' and 'time' properties
				: proTimer // No match - Keep original (This probably should not happen - let the list be updated in timersUpdate())
		})

		this.checkFeedbacks()

		if (this.config.exta_debug_logs) {
			this.log('debug', 'propresenterStateStore.proTimers: ' + JSON.stringify(this.propresenterStateStore.proTimers))
		}
	}

	screenStatusUpdated = (statusJSONObject: StatusUpdateJSON) => {
		if (statusJSONObject.url.includes('audience')) {
			SetVariableValues(this, { audience_screen_active: statusJSONObject.data })
			this.propresenterStateStore.proScreensStatus.audience = statusJSONObject.data
		}
		if (statusJSONObject.url.includes('stage')) {
			SetVariableValues(this, { stage_screen_active: statusJSONObject.data })
			this.propresenterStateStore.proScreensStatus.stage = statusJSONObject.data
		}
		this.checkFeedbacks()
	}

	layersStatusUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.propresenterStateStore.proLayersStatus = statusJSONObject.data
		this.checkFeedbacks()
	}

	videoCountdownTimerUpdated = (videoCountdownTimerJSONObject: StatusUpdateJSON) => {
		// Convert time format to seconds
		const timeInSeconds = timestampToSeconds(videoCountdownTimerJSONObject.data)

		SetVariableValues(this, {
			video_countdown_timer: videoCountdownTimerJSONObject.data,
			video_countdown_timer_seconds: timeInSeconds,
		})
	}

	presentationSlideIndexUpdate = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'presentationSlideIndexUpdate: ' + JSON.stringify(statusJSONObject))

		if (!statusJSONObject.data) {
			// presentationSlideIndexUpdate missing data object
			this.log('debug', 'presentationSlideIndexUpdate: missing data: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				active_presentation_slide_index: '',
				active_presentation_slides_remaining: '',
				active_presentation_name: '',
				active_presentation_uuid: '',
				active_presentation_current_slide_label: '',
				active_presentation_current_slide_group_name: '',
			})
			return
		}

		if (statusJSONObject.data.presentation_index) {
			// ProPresenter can return a null presentation_index when no presentation is active
			const presentationIndex = statusJSONObject.data.presentation_index

			// Pro 21.4+ includes total_cues/remaining_cues directly on this status update, already respecting whichever
			// arrangement is in effect - trust these when present (also self-corrects active_presentation_slides_count
			// if the arrangement changes mid-presentation, without needing a fresh presentation/active push).
			// Older Pro versions/platforms don't send these - fall back to the count resolved by activePresentationUpdated
			// (via its playlistActiveGet() poll + arrangement resolution) and the existing derived math.
			const hasCueCounts =
				typeof presentationIndex.total_cues === 'number' && typeof presentationIndex.remaining_cues === 'number'

			const slidesCount = hasCueCounts
				? presentationIndex.total_cues
				: (this.getVariableValue('active_presentation_slides_count') as number)
			const slidesRemaining = hasCueCounts
				? presentationIndex.remaining_cues
				: Math.floor(slidesCount - presentationIndex.index - 1)

			// Look up the current slide's label/group name from the cached active presentation data (populated by
			// activePresentationUpdated on presentation/arrangement change) - no network round-trip per slide click.
			const activePresentationData = this.propresenterStateStore.activePresentationData
			const currentSlide = activePresentationData
				? this.getOrderedSlides(activePresentationData.presentation, activePresentationData.resolvedArrangementUUID)[
						presentationIndex.index
					]
				: undefined

			SetVariableValues(this, {
				active_presentation_slide_index: presentationIndex.index,
				active_presentation_slides_count: slidesCount,
				active_presentation_slides_remaining: slidesRemaining,
				// This status update includes the name and uuid of the presentation - so we can update these variables too
				active_presentation_name: presentationIndex.presentation_id?.name,
				active_presentation_uuid: presentationIndex.presentation_id?.uuid,
				active_presentation_index: presentationIndex.presentation_id?.index, // Note that this requires later versions of ProPresenter
				active_presentation_current_slide_label: currentSlide?.label ?? '',
				active_presentation_current_slide_group_name: currentSlide?.groupName ?? '',
			})
		} else {
			SetVariableValues(this, {
				// For the times when no presentation is active:
				active_presentation_slide_index: '',
				active_presentation_slides_remaining: '',
				active_presentation_name: '',
				active_presentation_uuid: '',
				active_presentation_current_slide_label: '',
				active_presentation_current_slide_group_name: '',
			})
		}
	}

	focusedPresentationUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'focusedPresentationUpdated: ' + JSON.stringify(statusJSONObject))
		if (statusJSONObject.data) {
			// Make sure the response contains the expected data object
			// Note: index/name/uuid are intentionally left unguarded here (not defaulted to '') - if ProPresenter
			// ever omits one of these fields, we want "undefined" to show up in the variable so it gets noticed,
			// rather than silently hiding the undefined values behind a blank value.
			SetVariableValues(this, {
				focused_presentation_index: statusJSONObject.data.index,
				focused_presentation_name: statusJSONObject.data.name,
				focused_presentation_uuid: statusJSONObject.data.uuid,
			})
		} else {
			// focusedPresentationUpdated missing data object
			this.log('debug', 'focusedPresentationUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				focused_presentation_index: '',
				focused_presentation_name: '',
				focused_presentation_uuid: '',
			})
		}
	}

	// Determines which arrangement UUID should apply to a given (currently active) presentation, based on how it was
	// triggered. Works for either the presentation destination or the announcements destination - /v1/playlist/active
	// reports both independently (a presentation and an announcement loop can run simultaneously, each governed by
	// their own, possibly-null, playlist item) - so the caller says which one it's resolving via `destination`.
	// Priority:
	//  1. Playlist-selected arrangement - when the presentation is governed by a playlist item (for that destination),
	//     that item's own arrangement selection wins - INCLUDING when it explicitly selects Master (arrangement_uuid
	//     absent). We must NOT fall back to the library default in that case: the playlist's choice of Master is
	//     deliberate, not unknown.
	//  2. Library-default arrangement (presentation.current_arrangement) - used ONLY when there is no governing
	//     playlist item at all for that destination, ie. the presentation was triggered directly from the library.
	//     This is the case the previous version of this code missed (it fell back to Master here instead).
	// Returns undefined when no usable UUID was found - callers should treat that as "use Master arrangement".
	private getArrangementUuidCandidate(
		presentation: any,
		activePlaylistResponse: RequestAndResponseJSONValue,
		destination: 'presentation' | 'announcements'
	): string | undefined {
		const playlistItem = activePlaylistResponse.data[destination]?.playlist_item // May or may not be present in response (for some versions of Pro - esp with PCO playlists)

		if (!playlistItem) {
			// No playlist item governs this destination - it was (most likely) triggered directly from the library.
			// Fall back to the presentation's own library-default arrangement instead of assuming Master.
			// presentation.current_arrangement is a bare arrangement UUID string; resolveArrangement() falls back to
			// Master if it doesn't resolve to a real arrangement.
			const libraryDefaultUuid: string | undefined = presentation.current_arrangement
			if (libraryDefaultUuid) {
				this.log(
					'debug',
					'No playlist_item for ' +
						destination +
						' in active playlist response. Using library-default arrangement: ' +
						libraryDefaultUuid
				)
			} else {
				this.log(
					'debug',
					'No playlist_item for ' +
						destination +
						' in active playlist response, and no library-default arrangement either. Using Master arrangement.'
				)
			}
			return libraryDefaultUuid
		}

		if (!playlistItem.presentation_info) {
			this.log('debug', destination + ' playlist_item has no presentation_info. Using Master arrangement.')
			return undefined
		}

		const arrangementUuid = playlistItem.presentation_info.arrangement_uuid // May or may not be present (for some versions of Pro)
		if (!arrangementUuid) {
			this.log('debug', 'No arrangement_uuid in ' + destination + ' presentation_info - Using Master arrangement.')
		}
		return arrangementUuid
	}

	// Resolves an arrangement UUID (from whichever source) to an actual arrangement object within the given
	// presentation - the same validation applies no matter where the candidate UUID came from.
	// Returns undefined (=> caller should use Master arrangement) if the UUID doesn't resolve to a usable arrangement.
	private resolveArrangement(
		presentation: any,
		arrangementUuid: string | undefined
	): ProPresentationArrangement | undefined {
		if (!arrangementUuid) return undefined

		if (!presentation.arrangements) {
			// Seen in some responses (eg some PCO playlist configurations) where presentation.arrangements is missing entirely
			this.log('debug', 'presentation has no arrangements array. Using Master arrangement.')
			return undefined
		}

		const arrangement = presentation.arrangements.find(
			(arrangement: ProPresentationArrangement) => arrangement.id.uuid == arrangementUuid
		)
		if (!arrangement) {
			this.log(
				'debug',
				'Arrangement ' + arrangementUuid + ' not found in presentation arrangements. Using Master arrangement'
			)
			return undefined
		}
		if ((arrangement.groups?.length ?? 0) == 0) {
			// Workaround: Pro 21.3.1 on Windows reports the master arrangement as an arrangement with no groups.
			this.log('debug', 'Arrangement ' + arrangementUuid + ' has zero (or missing) groups. Assuming Master arrangement')
			return undefined
		}

		return arrangement
	}

	// Flattens a presentation's slides into document order, respecting whichever arrangement governs it (or all
	// groups, in document order, when arrangementUuidCandidate is undefined/doesn't resolve - ie. Master). Re-resolves
	// the arrangement from scratch each call via resolveArrangement() (cheap, local, no network) rather than trusting
	// a pre-validated result, so this stays correct even if what gets cached in activePresentationData changes later.
	// Used both for the current-slide-label/group-name variables below and for trigger-by-label actions (actions.ts) -
	// public (not private) for that reason.
	getOrderedSlides(
		presentation: any,
		arrangementUuidCandidate: string | undefined
	): { uuid: string; label: string; groupName: string }[] {
		const arrangement = this.resolveArrangement(presentation, arrangementUuidCandidate)

		let groups: any[]
		if (arrangement) {
			groups = []
			for (const groupUuid of arrangement.groups) {
				// presentation.groups is optionally-chained here (rather than guarded above) so a missing group is reported per-groupUuid, same as a group that's simply not found
				const group = presentation.groups?.find((g: any) => g.uuid == groupUuid)
				if (group) {
					groups.push(group)
				} else {
					this.log('debug', 'Group ' + groupUuid + ' from arrangement not found in presentation groups')
				}
			}
		} else if (presentation.groups) {
			groups = presentation.groups
		} else {
			this.log('debug', 'presentation has no groups array - cannot enumerate slides')
			groups = []
		}

		const slides: { uuid: string; label: string; groupName: string }[] = []
		for (const group of groups) {
			if (!group.slides) {
				this.log('debug', 'Group has no slides array, treating as 0 slides: ' + JSON.stringify(group))
				continue
			}
			for (const slide of group.slides) {
				slides.push({
					uuid: slide.uuid,
					label: slide.label ?? '',
					groupName: group.name ?? '',
				})
			}
		}
		return slides
	}

	activePresentationUpdated = async (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'activePresentationUpdated: ' + JSON.stringify(statusJSONObject))
		const thisUpdate = ++this.activePresentationUpdateSeq // Used below to drop results if a newer update arrived meanwhile

		if (!statusJSONObject.data) {
			// activePresentationUpdated missing data object
			this.log('debug', 'activePresentationUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			this.propresenterStateStore.activePresentationData = null
			SetVariableValues(this, {
				active_presentation_index: '',
				active_presentation_slides_remaining: '',
				active_presentation_slide_index: '',
				active_presentation_name: '',
				active_presentation_uuid: '',
				active_presentation_current_slide_label: '',
				active_presentation_current_slide_group_name: '',
			})
			return
		}

		if (statusJSONObject.data.presentation) {
			// ProPresenter can return a null presentation when no presentation is active
			SetVariableValues(this, {
				active_presentation_index: statusJSONObject.data.presentation.id?.index ?? '', // Note that this requires later versions of ProPresenter
				active_presentation_name: statusJSONObject.data.presentation.id?.name ?? '',
				active_presentation_uuid: statusJSONObject.data.presentation.id?.uuid ?? '',
			})

			// The ProPresenter API doesn't return the total number of slides, we have to figure this out based on current arrangement and group slide counts
			// Older versions of ProPresenter do not return playlist arrangement information - it was not added until (about) version 21.
			// At the time of writing, the current version of Pro on Mac would automatically post playlist/active status updates automatically upon every presentation change...
			// ...It would have been easy to do the total slides calculation purely in response to playlist/active but Pro on Windows was not posting the same updates - so that option is not currently available.
			// Instead, we calculate here in presentation/active updates and synchronously poll the active playlist for current arrangement.
			// See getArrangementUuidCandidate()/resolveArrangement()/getOrderedSlides() above for how the arrangement is
			// determined and slides enumerated (respects both playlist-selected arrangements and, for library-triggered
			// presentations, the library-default arrangement).
			const activePlaylistResponse: RequestAndResponseJSONValue = await this.ProPresenter.playlistActiveGet()
			if (thisUpdate !== this.activePresentationUpdateSeq) {
				this.log(
					'debug',
					'activePresentationUpdated: newer presentation update arrived meanwhile - discarding this one'
				)
				return
			}
			if (activePlaylistResponse.ok) {
				this.log('debug', 'Polled activePlaylist: ' + JSON.stringify(activePlaylistResponse.data))

				const presentation = statusJSONObject.data.presentation
				const arrangementUuidCandidate = this.getArrangementUuidCandidate(
					presentation,
					activePlaylistResponse,
					'presentation'
				)

				// Cache the raw presentation JSON + arrangement candidate so slide-label lookups (current-slide-label
				// variables below, and future trigger-by-label actions) can be resolved locally, without a network
				// round-trip per slide click. Updated here (on presentation/arrangement change) only - not per click.
				this.propresenterStateStore.activePresentationData = {
					presentation,
					resolvedArrangementUUID: arrangementUuidCandidate,
				}

				const orderedSlides = this.getOrderedSlides(presentation, arrangementUuidCandidate)

				// Also (re-)apply the current-slide-label/group-name variables here, using whatever slide index is
				// already known (maintained by presentationSlideIndexUpdate). This closes a race on the very first
				// slide of a freshly-triggered presentation: ProPresenter can push presentation/slide_index for that
				// first slide before this handler's playlistActiveGet() poll above (needed to resolve the arrangement)
				// has resolved - so presentationSlideIndexUpdate can run, find activePresentationData still null/stale,
				// and write blank label/group values before the cache above is ready. Recomputing here, now that the
				// cache is fresh, means whichever handler finishes last leaves the correct value: if this handler
				// finishes first instead, presentationSlideIndexUpdate will shortly overwrite with the same correct
				// result anyway once its own slide_index update arrives - so this is safe either way.
				const currentSlideIndex = this.getVariableValue('active_presentation_slide_index')
				const currentSlide = typeof currentSlideIndex === 'number' ? orderedSlides[currentSlideIndex] : undefined

				SetVariableValues(this, {
					active_presentation_slides_count: orderedSlides.length,
					active_presentation_current_slide_label: currentSlide?.label ?? '',
					active_presentation_current_slide_group_name: currentSlide?.groupName ?? '',
				})
			}
		} else {
			this.propresenterStateStore.activePresentationData = null
			SetVariableValues(this, {
				active_presentation_index: '', // Note that this seems to return invalid indexes. Keeping it here for the future, in case it becomes useful in a future version of ProPresenter
				active_presentation_slides_remaining: '',
				active_presentation_slide_index: '',
				active_presentation_name: '',
				active_presentation_uuid: '',
				active_presentation_current_slide_label: '',
				active_presentation_current_slide_group_name: '',
			})
		}
	}

	activePlaylistUpdated = async (statusJSONObject: StatusUpdateJSON) => {
		// TODO: Consider adding logic to re-calculate totalslide count when user changes arrangement and re-triggers...
		this.log('debug', 'activePlaylistUpdated: ' + JSON.stringify(statusJSONObject))

		if (!statusJSONObject.data) {
			// activePlaylistUpdated missing data object
			this.log('debug', 'activePlaylistUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				active_presentation_playlist_name: '',
				active_presentation_playlist_index: '',
				active_presentation_playlist_uuid: '',
				active_presentation_playlist_item_name: '',
				active_presentation_playlist_item_index: '',
				active_presentation_playlist_item_uuid: '',
				active_announcement_playlist_name: '',
				active_announcement_playlist_index: '',
				active_announcement_playlist_uuid: '',
				active_announcement_playlist_item_name: '',
				active_announcement_playlist_item_index: '',
				active_announcement_playlist_item_uuid: '',
			})
			return
		}

		if (statusJSONObject.data.presentation) {
			// Some responses (eg some PCO playlist configurations) may not include a presentation object
			if (statusJSONObject.data.presentation.playlist) {
				SetVariableValues(this, {
					active_presentation_playlist_name: statusJSONObject.data.presentation.playlist.name,
					active_presentation_playlist_index: statusJSONObject.data.presentation.playlist.index,
					active_presentation_playlist_uuid: statusJSONObject.data.presentation.playlist.uuid,
				})

				const activePlaylistItemsResponse: RequestAndResponseJSONValue = await this.ProPresenter.playlistPlaylistIdGet(
					statusJSONObject.data.presentation.playlist.uuid
				)
				const activePlaylistItems: any = activePlaylistItemsResponse.ok
					? activePlaylistItemsResponse.data?.items
					: undefined
				if (Array.isArray(activePlaylistItems)) {
					SetVariableValues(this, {
						active_presentation_playlist_json: JSON.stringify(activePlaylistItems),
						active_presentation_playlist_item_names: (activePlaylistItems as any).map((a: any) => a?.id?.name ?? ''),
					})
				}
			} else {
				SetVariableValues(this, {
					active_presentation_playlist_name: '',
					active_presentation_playlist_index: '',
					active_presentation_playlist_uuid: '',
				})
			}

			if (statusJSONObject.data.presentation.item) {
				SetVariableValues(this, {
					active_presentation_playlist_item_name: statusJSONObject.data.presentation.item.name,
					active_presentation_playlist_item_index: statusJSONObject.data.presentation.item.index,
					active_presentation_playlist_item_uuid: statusJSONObject.data.presentation.item.uuid,
				})
			} else {
				SetVariableValues(this, {
					active_presentation_playlist_item_name: '',
					active_presentation_playlist_item_index: '',
					active_presentation_playlist_item_uuid: '',
				})
			}
		} else {
			// activePlaylistUpdated missing data.presentation object
			this.log('debug', 'activePlaylistUpdated: missing data.presentation: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				active_presentation_playlist_name: '',
				active_presentation_playlist_index: '',
				active_presentation_playlist_uuid: '',
				active_presentation_playlist_item_name: '',
				active_presentation_playlist_item_index: '',
				active_presentation_playlist_item_uuid: '',
			})
		}

		if (statusJSONObject.data.announcements) {
			// Some responses (eg some PCO playlist configurations) may not include an announcements object
			if (statusJSONObject.data.announcements.playlist) {
				SetVariableValues(this, {
					active_announcement_playlist_name: statusJSONObject.data.announcements.playlist.name,
					active_announcement_playlist_index: statusJSONObject.data.announcements.playlist.index,
					active_announcement_playlist_uuid: statusJSONObject.data.announcements.playlist.uuid,
				})
			} else {
				SetVariableValues(this, {
					active_announcement_playlist_name: '',
					active_announcement_playlist_index: '',
					active_announcement_playlist_uuid: '',
				})
			}

			if (statusJSONObject.data.announcements.item) {
				SetVariableValues(this, {
					active_announcement_playlist_item_name: statusJSONObject.data.announcements.item.name,
					active_announcement_playlist_item_index: statusJSONObject.data.announcements.item.index,
					active_announcement_playlist_item_uuid: statusJSONObject.data.announcements.item.uuid,
				})
			} else {
				SetVariableValues(this, {
					active_announcement_playlist_item_name: '',
					active_announcement_playlist_item_index: '',
					active_announcement_playlist_item_uuid: '',
				})
			}
		} else {
			// activePlaylistUpdated missing data.announcements object
			this.log('debug', 'activePlaylistUpdated: missing data.announcements: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				active_announcement_playlist_name: '',
				active_announcement_playlist_index: '',
				active_announcement_playlist_uuid: '',
				active_announcement_playlist_item_name: '',
				active_announcement_playlist_item_index: '',
				active_announcement_playlist_item_uuid: '',
			})
		}
	}

	focusedPlaylistUpdated = async (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'focusedPlaylistUpdated: ' + JSON.stringify(statusJSONObject))

		if (!statusJSONObject.data) {
			// focusedPlaylistUpdated missing data object
			this.log('debug', 'focusedPlaylistUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				focused_playlist_name: '',
			})
			return
		}

		if (statusJSONObject.data.playlist) {
			SetVariableValues(this, {
				focused_playlist_name: statusJSONObject.data.playlist.name,
			})
			const focusedPlaylistItemsResponse: RequestAndResponseJSONValue = await this.ProPresenter.playlistPlaylistIdGet(
				statusJSONObject.data.playlist.uuid
			)
			this.log('debug', 'focusedPlaylistItems: ' + JSON.stringify(focusedPlaylistItemsResponse))
			const focusedPlaylistItems: any = focusedPlaylistItemsResponse.ok
				? focusedPlaylistItemsResponse.data?.items
				: undefined
			if (Array.isArray(focusedPlaylistItems)) {
				SetVariableValues(this, {
					focused_playlist_items_json: JSON.stringify(focusedPlaylistItems),
				})
				SetVariableValues(this, {
					focused_playlist_item_names: (focusedPlaylistItems as any).map((a: any) => a?.id?.name ?? ''),
				})
			} else {
				this.log(
					'debug',
					'Error getting focused playlist items: ' +
						focusedPlaylistItemsResponse.status +
						': ' +
						focusedPlaylistItemsResponse.data
				)
			}
		} else {
			SetVariableValues(this, {
				focused_playlist_name: '',
			})
		}
	}

	announcementSlideIndexUpdated = (statusJSONObject: StatusUpdateJSON) => {
		if (this.config.exta_debug_logs) {
			this.log('debug', 'announcementSlideIndexUpdated: ' + JSON.stringify(statusJSONObject))
		}

		if (!statusJSONObject.data) {
			// announcementSlideIndexUpdated missing data object
			this.log('debug', 'announcementSlideIndexUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			SetVariableValues(this, {
				active_announcement_slide_index: '',
				active_announcement_name: '',
				active_announcement_uuid: '',
			})
			return
		}

		if (statusJSONObject.data.announcement_index) {
			// ProPresenter can return a null presentation_index when no announcement is active
			SetVariableValues(this, {
				active_announcement_slide_index: statusJSONObject.data.announcement_index.index,
				active_announcement_name: statusJSONObject.data.announcement_index.presentation_id.name,
				active_announcement_uuid: statusJSONObject.data.announcement_index.presentation_id.uuid,
			})
		} else {
			SetVariableValues(this, {
				active_announcement_slide_index: '',
				active_announcement_name: '',
				active_announcement_uuid: '',
			})
		}
	}

	activeLookUpdated = (statusJSONObject: StatusUpdateJSON) => {
		if (!statusJSONObject.data || !statusJSONObject.data.id) {
			// activeLookUpdated missing data/data.id object
			this.log('debug', 'activeLookUpdated: missing data.id: ' + JSON.stringify(statusJSONObject))
			return
		}

		this.log(
			'debug',
			'activeLookUpdated: ' + JSON.stringify(statusJSONObject) + ' lookname: ' + statusJSONObject.data.id.name
		)
		SetVariableValues(this, {
			active_look_name: statusJSONObject.data.id.name,
			active_look_uuid: statusJSONObject.data.id.uuid,
		})

		// Update active look in state store
		this.propresenterStateStore.activeLookID.uuid = statusJSONObject.data.id.uuid
		this.propresenterStateStore.activeLookID.name = statusJSONObject.data.id.name
		this.propresenterStateStore.activeLookID.index = statusJSONObject.data.id.index

		this.checkFeedbacks()
	}

	clearGroupsUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'clearGroupsUpdated: ' + JSON.stringify(statusJSONObject))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'clearGroupsUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Update list of cleargroups in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.clearGroupChoices = statusJSONObject.data.map(
			(clearGroup: { id: { uuid: string; name: string } }) => ({ id: clearGroup.id.uuid, label: clearGroup.id.name })
		)
		this.initActions()
	}

	looksUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'looksUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'looksUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Update list of looks in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.looksChoices = statusJSONObject.data.map(
			(look: { id: { uuid: string; name: string } }) => ({ id: look.id.name, label: look.id.name })
		) // Note that we use the look name and not the UUID - as the active look will always have a different UUID, than any of the UUID in the list of configured looks - no idea why or how this is useful.
		// Update Actions and Feedbacks (both are rate limited)
		this.initActions()
		this.initFeedbacks()
	}

	macrosUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'macrosUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'macrosUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Update list of macros in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.macroChoices = statusJSONObject.data.map(
			(macro: { id: { uuid: string; name: string } }) => ({ id: macro.id.uuid, label: macro.id.name })
		)
		// Update propresenterStateStore.proMacros
		this.propresenterStateStore.proMacros = statusJSONObject.data
		// Update Actions (this is rate limited)
		this.initActions()
	}

	propsUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'propsUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'propsUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Create a list of props in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.propChoices = statusJSONObject.data.map(
			(prop: { id: { uuid: string; name: string } }) => ({ id: prop.id.uuid, label: prop.id.name })
		)
		// Update propresenterStateStore.proProps
		this.propresenterStateStore.proProps = statusJSONObject.data.map(
			(prop: { id: { uuid: string; name: string; index: number }; is_active: boolean }) => ({
				id: { uuid: prop.id.uuid, name: prop.id.name, index: prop.id.index },
				is_active: prop.is_active,
			})
		)
		this.checkFeedbacks()
		// Update Actions and Feedbacks (both are rate limited)
		this.initActions()
		this.initFeedbacks()
	}

	globalGroupsUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'propsUpdated: ' + JSON.stringify(statusJSONObject.data))
		// Store global groups in propresenterStateStore
		this.propresenterStateStore.proGroups = statusJSONObject.data
		if (this.config.exta_debug_logs) {
			this.log('debug', 'Got Groups: ' + JSON.stringify(this.propresenterStateStore.proGroups))
		}
		// Update Actions (this is rate limited)
		this.initActions()
	}

	videoInputsUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'videoInputsUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'videoInputsUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Create a list of video inputs in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.videoInputChoices = statusJSONObject.data.map(
			(videoInput: { uuid: string; name: string }) => ({ id: videoInput.uuid, label: videoInput.name })
		)
		// Update Actions (this is rate limited)
		this.initActions()
	}

	stageScreensUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'stageScreensUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'stageScreensUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Update localState with new stageScreensWithLayout definitions
		// (varid is a clean form of the variable ID with - remvoed from UUID)
		this.propresenterStateStore.stageScreensWithLayout = statusJSONObject.data.map(
			(stageScreenWithLayout: {
				screen: { uuid: string; name: string; index: number }
				layout: { uuid: string; name: string; index: number }
			}) => ({
				id: {
					uuid: stageScreenWithLayout.screen.uuid,
					name: stageScreenWithLayout.screen.name,
					index: stageScreenWithLayout.screen.index,
				},
				varid: 'stagescreen_' + stageScreenWithLayout.screen.uuid.replace(/-/g, '') + '_layout',
				layout_uuid: stageScreenWithLayout.layout.uuid,
				layout_name: stageScreenWithLayout.layout.name,
				layout_index: stageScreenWithLayout.layout.index,
			})
		)

		// Create a list of stage screens in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.stageScreenChoices = statusJSONObject.data.map(
			(stageScreenWithLayout: { screen: { uuid: string; name: string } }) => ({
				id: stageScreenWithLayout.screen.uuid,
				label: stageScreenWithLayout.screen.name,
			})
		)
		// Update Actions and Feedbacks (both are rate limited)
		this.initActions()
		this.initFeedbacks()

		// Update all the dynamic stagescreen_layout var values
		let newStageScreensWithLayout = {}
		for (const stageScreenWithLayout of statusJSONObject.data) {
			newStageScreensWithLayout = {
				...newStageScreensWithLayout,
				...{
					['stagescreen_' + stageScreenWithLayout.screen.uuid.replace(/-/g, '') + '_layout']:
						stageScreenWithLayout.layout.name,
				},
			}
		}
		SetVariableValues(this, {
			...newStageScreensWithLayout,
		})

		this.checkFeedbacks()

		// Reset variable definitions (rate-limited)
		this.initVariables()
	}

	stageScreenLayoutsUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'stageScreenLayoutsUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'stageScreenLayoutsUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Create a list of stage screen layouts in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.stageScreenLayoutChoices = statusJSONObject.data.map(
			(stageScreenLayout: { id: { uuid: string; name: string } }) => ({
				id: stageScreenLayout.id.uuid,
				label: stageScreenLayout.id.name,
			})
		)

		this.checkFeedbacks()

		// Update Actions and Feedbacks (both are rate limited)
		this.initActions()
		this.initFeedbacks()
	}

	stageMessageUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'stageMessageUpdated: ' + JSON.stringify(statusJSONObject.data))
		this.propresenterStateStore.stageMessage = statusJSONObject.data
		SetVariableValues(this, {
			stage_message: statusJSONObject.data,
		})
		this.checkFeedbacks()
	}

	messagesUpdated = (statusJSONObject: StatusUpdateJSON) => {
		this.log('debug', 'messagesUpdated: ' + JSON.stringify(statusJSONObject.data))
		if (!Array.isArray(statusJSONObject.data)) {
			this.log('debug', 'messagesUpdated: expected an array, got: ' + JSON.stringify(statusJSONObject))
			return
		}
		// Create a list of messages in the dropdown choices format  { id: string, label: string}
		this.propresenterStateStore.messageChoices = statusJSONObject.data.map(
			(message: { id: { uuid: string; name: string } }) => ({ id: message.id.uuid, label: message.id.name })
		)

		// Update the list of dynamically created text inputs for all message tokens...
		let newMessageTokenInputs: CompanionInputFieldTextInput[] = []
		for (const message of statusJSONObject.data as ProMessage[]) {
			const messageUUID: string = message.id.uuid
			if (!Array.isArray(message.tokens)) {
				this.log('debug', 'messagesUpdated: message has no tokens array, skipping: ' + JSON.stringify(message))
				continue
			}
			for (const messageToken of message.tokens) {
				// The ID of a token field will contain 3 chars to designate the token type.
				let messageTokenTypeCode: string = '???' // Default is unknown: '???'.
				// Update to 'txt' for text tokens and 'tmr' for timer tokens.
				if (messageToken.text) messageTokenTypeCode = 'txt'
				else if (messageToken.timer) messageTokenTypeCode = 'tmr'

				newMessageTokenInputs.push({
					type: 'textinput',
					label: messageToken.name,
					id: messageUUID + '__' + messageTokenTypeCode + '__' + messageToken.name, // "Parent" message UUID __ 3 Char type __ TokenName
					isVisibleData: { messageUUID },
					isVisible: (options, isVisibleData) => {
						return (
							(options.message_id_dropdown as string) == isVisibleData.messageUUID &&
							(options.message_operation as string) == 'show'
						)
					},
					useVariables: true,
				})
			}
		}
		// Update new tokens stored in local cache (initActions will use these to build Message action that includes these tokens)
		this.propresenterStateStore.messageTokenInputs = newMessageTokenInputs

		// Update Actions (this is rate limited)
		this.initActions()
	}

	transportLayerUpdated = (statusJSONObject: StatusUpdateJSON) => {
		if (!statusJSONObject.data) {
			// transportLayerUpdated missing data object
			this.log('debug', 'transportLayerUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			return
		}

		const url = statusJSONObject.url
		switch (url) {
			case 'transport/presentation/current':
				SetVariableValues(this, {
					transport_presentation_layer_isplaying: statusJSONObject.data.is_playing,
					transport_presentation_layer_media_name: statusJSONObject.data.name,
					transport_presentation_layer_media_duration: statusJSONObject.data.duration,
				})
				this.propresenterStateStore.proTransportLayersStatus.presentation = statusJSONObject.data.is_playing
				break
			case 'transport/announcement/current':
				SetVariableValues(this, {
					transport_announcement_layer_isplaying: statusJSONObject.data.is_playing,
					transport_announcement_layer_media_name: statusJSONObject.data.name,
					transport_announcement_layer_media_duration: statusJSONObject.data.duration,
				})
				this.propresenterStateStore.proTransportLayersStatus.announcement = statusJSONObject.data.is_playing
				break
			case 'transport/audio/current':
				SetVariableValues(this, {
					transport_audio_layer_isplaying: statusJSONObject.data.is_playing,
					transport_audio_layer_media_name: statusJSONObject.data.name,
					transport_audio_layer_media_duration: statusJSONObject.data.duration,
				})
				this.propresenterStateStore.proTransportLayersStatus.audio = statusJSONObject.data.is_playing
				break
		}
		this.checkFeedbacks()
	}

	transportAudioTime = (statusJSONObject: StatusUpdateJSON) => {
		SetVariableValues(this, {
			transport_audio_layer_time: statusJSONObject.data,
			audio_countdown_timer: secondsToTimestamp(
				Math.floor((this.getVariableValue('transport_audio_layer_media_duration') as number) - statusJSONObject.data),
				'HH:mm:ss'
			),
		})
	}

	captureStatusUpdated = (statusJSONObject: StatusUpdateJSON) => {
		if (this.config.exta_debug_logs) {
			this.log('debug', 'captureStatusUpdated: ' + JSON.stringify(statusJSONObject))
		}

		if (!statusJSONObject.data) {
			// captureStatusUpdated missing data object
			this.log('debug', 'captureStatusUpdated: missing data: ' + JSON.stringify(statusJSONObject))
			return
		}

		SetVariableValues(this, {
			capture_status: statusJSONObject.data.status,
			capture_time: statusJSONObject.data.capture_time,
			capture_time_seconds: timestampToSeconds(statusJSONObject.data.capture_time),
			capture_time_custom: secondsToTimestamp(
				timestampToSeconds(statusJSONObject.data.capture_time),
				this.config.custom_timer_format_string
			),
		})

		this.checkFeedbacks()
	}

	// Return config fields for web config
	getConfigFields() {
		return GetConfigFields(this)
	}

	initActions() {
		// This function is called whenever things like looks, props, macros and video_inputs are updated in ProPresenter (sometimes at each keystroke during a rename)
		// It will call setActionDefinitions(GetActions(this)) to build/refresh ALL actions from scratch....
		// However, calls to setActionDefinitions(GetActions(this)) are a little "expensive", and should not be called "too often".
		// Therefore, this function includes logic to rate-limit (and coalesce) calls to setActionDefinitions(GetActions(this)) to ensure a gap of at least 2000msec between calls.

		const timeSinceLastsetActionDefinitionsCall: number = Date.now() - this.lastSetActionDefinitionsTime // Calculate time since last call of setActionDefinitions
		if (this.lastSetActionDefinitionsTime == 0 || timeSinceLastsetActionDefinitionsCall > 2000) {
			// If setActionDefinitions has not yet been called, or the time since the last call is greater than 2000msec, then it's okay to call it now...
			this.setActionDefinitions(GetActions(this))
			this.lastSetActionDefinitionsTime = Date.now() // Record new time of last call - for rate-limiting logic
		} else {
			// If it has been less than 2000msec since the last call...
			// Check if there is (not) already a previously created pending call to setActionDefinitions and set one up if not (do nothing is one is pending)
			if (!this.setActionDefinitionsTimeoutId) {
				// Create a pending call to setActionDefinitions - ensuring at least a 2000 msec time since last time it was called
				this.setActionDefinitionsTimeoutId = setTimeout(() => {
					this.lastSetActionDefinitionsTime = Date.now()
					this.setActionDefinitions(GetActions(this))
					if (this.setActionDefinitionsTimeoutId) clearTimeout(this.setActionDefinitionsTimeoutId)
					this.setActionDefinitionsTimeoutId = null
				}, 2000 - timeSinceLastsetActionDefinitionsCall)
			}
		}
	}

	initPresets() {
		this.setPresetDefinitions(GetPresets(this))
	}

	initVariables() {
		// This function is called at startup to deinfe the basic set of static variables.
		// But it is ALSO called  whenever things like the definitions of timers, screens and stage layouts are updated in ProPresenter (sometimes at each keystroke during a rename) to set dynamic variable based on state data updates from ProPresenter
		// It will call setVariableDefinitions(GetVariableDefinitions(this.propresenterStateStore)) to build/refresh ALL variables from scratch....(There is no way to keep existing vars and just add/remove as state changes)
		// However, calls to setVariableDefinitions(GetVariableDefinitions(this.propresenterStateStore)) are a little "expensive", so this should not be called "too often".
		// Therefore, this function includes logic to rate-limit (and coalesce) calls to setVariableDefinitions(GetVariableDefinitions(this.propresenterStateStore)) to ensure a gap of at least 2000msec between calls.
		// It also employs ResetVariablesFromLocalCache() to return values to variables from cached data whenever variable are re-created.

		const timeSinceLastSetVariableDefinitionsTimeCall: number = Date.now() - this.lastSetVariableDefinitionsTime // Calculate time since last call of setVariableDefinitions
		if (this.lastSetVariableDefinitionsTime == 0 || timeSinceLastSetVariableDefinitionsTimeCall > 2000) {
			// If setVariableDefinitions has not yet been called, or the time since the last call is greater than 2000msec, then it's okay to call it now...
			if (this.config.exta_debug_logs) {
				this.log('debug', 'Immediate call to setVariableDefinitions()')
			}
			this.lastSetVariableDefinitionsTime = Date.now()
			this.setVariableDefinitions(GetVariableDefinitions(this.propresenterStateStore))
			ResetVariablesFromLocalCache(this) // Update variable values from previously cached old values
		} else {
			// Create a pending call to setVariableDefinitions - ensuring at least a 2000 msec time since last time it was called
			if (!this.setVariableDefinitionsTimeoutId) {
				this.setVariableDefinitionsTimeoutId = setTimeout(() => {
					if (this.config.exta_debug_logs) {
						this.log('debug', 'Delayed call to setVariableDefinitions()')
					}
					this.lastSetVariableDefinitionsTime = Date.now()
					this.setVariableDefinitions(GetVariableDefinitions(this.propresenterStateStore))
					ResetVariablesFromLocalCache(this) // Update variable values from previously cached old values
					if (this.setVariableDefinitionsTimeoutId) clearTimeout(this.setVariableDefinitionsTimeoutId)
					this.setVariableDefinitionsTimeoutId = null
				}, 2000 - timeSinceLastSetVariableDefinitionsTimeCall)
			}
		}
	}

	initFeedbacks() {
		// This function is called whenever things like looks, props, timers, and stage screens are updated in ProPresenter (sometimes at each keystroke during a rename)
		// It will call setFeedbackDefinitions(GetFeedbacks(this)) to build/refresh ALL feedbacks from scratch....
		// However, calls to setFeedbackDefinitions(GetFeedbacks(this)) are a little "expensive", and should not be called "too often".
		// Therefore, this function includes logic to rate-limit (and coalesce) calls to setFeedbackDefinitions(GetFeedbacks(this)) to ensure a gap of at least 2000msec between calls.

		const timeSinceLastSetFeedbackDefinitionsCall: number = Date.now() - this.lastSetFeedbackDefinitionsTime // Calculate time since last call of setFeedbackDefinitions
		if (this.lastSetFeedbackDefinitionsTime == 0 || timeSinceLastSetFeedbackDefinitionsCall > 2000) {
			// If setFeedbackDefinitions has not yet been called, or the time since the last call is greater than 2000msec, then it's okay to call it now...
			this.setFeedbackDefinitions(GetFeedbacks(this))
			this.lastSetFeedbackDefinitionsTime = Date.now() // Record new time of last call - for rate-limiting logic
		} else {
			// If it has been less than 2000msec since the last call...
			// Check if there is (not) already a previously created pending call to setFeedbackDefinitions and set one up if not (do nothing if one is pending)
			if (!this.setFeedbackDefinitionsTimeoutId) {
				// Create a pending call to setFeedbackDefinitions - ensuring at least a 2000 msec time since last time it was called
				this.setFeedbackDefinitionsTimeoutId = setTimeout(() => {
					this.lastSetFeedbackDefinitionsTime = Date.now()
					this.setFeedbackDefinitions(GetFeedbacks(this))
					if (this.setFeedbackDefinitionsTimeoutId) clearTimeout(this.setFeedbackDefinitionsTimeoutId)
					this.setFeedbackDefinitionsTimeoutId = null
				}, 2000 - timeSinceLastSetFeedbackDefinitionsCall)
			}
		}
	}

	processIncommingData(requestResponse: RequestAndResponseJSONValue) {
		if (this.config.exta_debug_logs) {
			this.log('debug', `processingIncommingData: ${JSON.stringify(requestResponse)}`)
		}
		if (
			requestResponse &&
			requestResponse.path &&
			requestResponse.data &&
			requestResponse.status &&
			requestResponse.ok
		) {
			if (this.config.exta_debug_logs) {
				this.log('debug', 'STATUS OK')
			}
			this.updateStatus(InstanceStatus.Ok) // Each time we receive an "ok" response, update module status to Ok
			const jsonData = requestResponse.data
			switch (requestResponse.path) {
				case '/version':
					SetVariableValues(this, {
						name: jsonData.name,
						platform: jsonData.platform,
						os_version: jsonData.os_version,
						version: jsonData.host_description,
					})
					break

				default:
					this.log('debug', 'missed an response handler for: ' + requestResponse.path)
					break
			}
		} else {
			this.updateStatus(InstanceStatus.UnknownWarning)
			this.log('error', `Getting this: ${JSON.stringify(requestResponse)}`)
		}
	}
}

runEntrypoint(ModuleInstance, [])
