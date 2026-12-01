/**
 * PC performance profiles ("Профіль ПК") for packs that ship a
 * dodoshield-pcprofiles.json file module in the distribution.
 *
 * The file lives on the distribution server next to the pack, so the set of
 * mods and settings per profile is changed there and every launcher picks it
 * up on the next launch. Format (see the file itself for the full readme):
 *
 * {
 *   "version": 1,                     // bump to re-apply options/configs/ram once
 *   "default": "medium",
 *   "optionsDataVersion": 4903,       // written as "version:" when options.txt is created
 *   "profiles": [ { "id", "name", "description", "ram",
 *                   "mods": { "enable": [...], "disable": [...] },
 *                   "options": { "renderDistance": 5, ... },
 *                   "configs": { "config/sodium-options.json": { ... } } } ]
 * }
 */
const fs            = require('fs-extra')
const os            = require('os')
const path          = require('path')
const { Type }      = require('helios-distribution-types')
const { LoggerUtil } = require('helios-core')

const ConfigManager = require('./configmanager')

const logger = LoggerUtil.getLogger('PcProfiles')

const PROFILE_FILE = 'dodoshield-pcprofiles.json'
const MARKER_FILE = '.dodoshield-pcprofile.json'
// options.txt keys whose string values are stored without quotes.
const UNQUOTED_OPTION_KEYS = new Set(['lang', 'tutorialStep', 'lastServer'])

/**
 * @param {HeliosServer} serv
 * @returns {HeliosModule | undefined} The module of the profile file, if the pack has one.
 */
function getProfilesModule(serv){
    if(serv == null) return undefined
    return serv.modules.find(m => m.rawModule.type === Type.File && m.rawModule.artifact.path === PROFILE_FILE)
}

exports.hasProfiles = function(serv){
    return getProfilesModule(serv) != null
}

function isValidProfiles(data){
    return data != null && Array.isArray(data.profiles) && data.profiles.length > 0
        && data.profiles.every(p => p != null && typeof p.id === 'string' && typeof p.name === 'string')
}

/**
 * Load the profile file of a pack: the live copy from the distribution server first,
 * the copy already downloaded into the instance when the server cannot be reached.
 *
 * @param {HeliosServer} serv
 * @returns {Promise<Object|null>} The parsed profiles, or null.
 */
exports.loadProfiles = async function(serv){
    const mdl = getProfilesModule(serv)
    if(mdl == null) return null
    try {
        const res = await fetch(mdl.rawModule.artifact.url + '?t=' + Date.now(), { cache: 'no-store' })
        if(!res.ok) throw new Error('HTTP ' + res.status)
        const data = await res.json()
        if(isValidProfiles(data)) return data
        logger.warn('Profile file from the server is malformed, trying the local copy.')
    } catch (err) {
        logger.warn('Could not download the profile file, trying the local copy.', err)
    }
    try {
        const data = JSON.parse(stripBom(await fs.readFile(mdl.getPath(), 'utf8')))
        if(isValidProfiles(data)) return data
    } catch (_e) { /* no local copy yet */ }
    return null
}

function stripBom(s){
    return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s
}

/**
 * @returns {Object|null} The profile the player picked for this pack, null if none (or it no longer exists).
 */
exports.getSelectedProfile = function(serverId, profiles){
    const id = ConfigManager.getPcProfile(serverId)
    if(id == null || profiles == null) return null
    return profiles.profiles.find(p => p.id === id) || null
}

exports.getProfileById = function(profiles, id){
    return profiles?.profiles.find(p => p.id === id) || null
}

/**
 * Store the player's choice and set the memory of the profile right away, so the
 * Java settings tab already shows it. Mods, options and configs follow on launch.
 */
exports.selectProfile = function(serv, profiles, profileId){
    const profile = exports.getProfileById(profiles, profileId)
    if(profile == null) throw new Error('Unknown profile ' + profileId)
    ConfigManager.setPcProfile(serv.rawServer.id, profile.id)
    applyRam(serv, profile)
    ConfigManager.save()
    logger.info(`PC profile for ${serv.rawServer.id} set to ${profile.id}`)
}

function applyRam(serv, profile){
    const ram = Number(profile.ram)
    if(!Number.isFinite(ram) || ram <= 0) return
    const id = serv.rawServer.id
    ConfigManager.ensureJavaConfig(id, serv.effectiveJavaOptions, serv.rawServer.javaOptions?.ram)
    const maxGb = ConfigManager.getAbsoluteMaxRAM(serv.rawServer.javaOptions?.ram)
    const minGb = ConfigManager.getAbsoluteMinRAM(serv.rawServer.javaOptions?.ram)
    const mb = Math.round(Math.max(minGb * 1024, Math.min(ram, maxGb * 1024)) / 512) * 512
    ConfigManager.setMaxRAM(id, mb + 'M')
    ConfigManager.setMinRAM(id, mb + 'M')
}

/**
 * Make the mod configuration, options.txt and mod configs match the selected profile.
 * Mods listed by the profile are enforced on every launch; options, configs and RAM are
 * written when the profile or the file's version changed (or options.txt is missing),
 * so the player's own later tweaks survive normal launches.
 *
 * @param {HeliosServer} serv
 * @param {Object} profiles
 */
exports.applyProfile = function(serv, profiles){
    const profile = exports.getSelectedProfile(serv.rawServer.id, profiles)
        || exports.getProfileById(profiles, profiles.default)
        || profiles.profiles[0]
    const id = serv.rawServer.id

    applyMods(serv, profile)

    const instDir = path.join(ConfigManager.getInstanceDirectory(), id)
    const markerPath = path.join(instDir, MARKER_FILE)
    let marker = {}
    try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) } catch (_e) { /* first run */ }
    const optionsPath = path.join(instDir, 'options.txt')
    const needsApply = marker.profile !== profile.id
        || marker.version !== profiles.version
        || !fs.existsSync(optionsPath)
    if(!needsApply){
        ConfigManager.save()
        return profile
    }

    fs.ensureDirSync(instDir)
    applyRam(serv, profile)
    if(profile.options != null){
        writeOptions(optionsPath, profile.options, profiles.optionsDataVersion)
    }
    for(const [rel, values] of Object.entries(profile.configs || {})){
        mergeJsonConfig(instDir, rel, values)
    }
    fs.writeFileSync(markerPath, JSON.stringify({ profile: profile.id, version: profiles.version }))
    ConfigManager.save()
    logger.info(`Applied PC profile ${profile.id} (v${profiles.version}) to ${id}`)
    return profile
}

/**
 * Switch the pack's optional mods to the selected profile's set (used by the settings
 * screen right after the player changes the profile).
 */
exports.applyModSelection = function(serv, profiles){
    const profile = exports.getSelectedProfile(serv.rawServer.id, profiles)
    if(profile != null) applyMods(serv, profile)
}

function applyMods(serv, profile){
    const enable = new Set(profile.mods?.enable || [])
    const disable = new Set(profile.mods?.disable || [])
    const modConf = ConfigManager.getModConfiguration(serv.rawServer.id)
    if(modConf == null) return
    for(const mdl of serv.modules){
        if(mdl.rawModule.type !== Type.FabricMod && mdl.rawModule.type !== Type.ForgeMod) continue
        if(mdl.getRequired().value) continue
        const vid = mdl.getVersionlessMavenIdentifier()
        const artifact = vid.split(':')[1]
        let value
        if(enable.has(artifact) || enable.has(vid)) value = true
        else if(disable.has(artifact) || disable.has(vid)) value = false
        else continue
        const cur = modConf.mods[vid]
        if(cur != null && typeof cur === 'object'){
            cur.value = value
        } else {
            modConf.mods[vid] = value
        }
    }
    ConfigManager.setModConfiguration(serv.rawServer.id, modConf)
}

function formatOptionValue(key, value){
    if(typeof value === 'string'){
        return UNQUOTED_OPTION_KEYS.has(key) || key.startsWith('key_') ? value : JSON.stringify(value)
    }
    if(typeof value === 'number' || typeof value === 'boolean'){
        return String(value)
    }
    return JSON.stringify(value)
}

/**
 * Set the given keys in options.txt, keeping every other line as it is.
 */
function writeOptions(file, values, dataVersion){
    let lines = []
    if(fs.existsSync(file)){
        lines = stripBom(fs.readFileSync(file, 'utf8')).split(/\r?\n/)
        while(lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    } else if(Number.isInteger(dataVersion)){
        lines.push('version:' + dataVersion)
    }
    const pending = new Map(Object.entries(values).filter(([k]) => /^[\w.]+$/.test(k)))
    lines = lines.map(line => {
        const idx = line.indexOf(':')
        if(idx < 0) return line
        const key = line.slice(0, idx)
        if(!pending.has(key)) return line
        const out = key + ':' + formatOptionValue(key, pending.get(key))
        pending.delete(key)
        return out
    })
    for(const [key, value] of pending){
        lines.push(key + ':' + formatOptionValue(key, value))
    }
    fs.writeFileSync(file, lines.join('\n') + '\n')
}

function isPlainObject(v){
    return v != null && typeof v === 'object' && !Array.isArray(v)
}

function deepMerge(target, source){
    for(const [k, v] of Object.entries(source)){
        if(isPlainObject(v) && isPlainObject(target[k])){
            deepMerge(target[k], v)
        } else {
            target[k] = isPlainObject(v) ? deepMerge({}, v) : v
        }
    }
    return target
}

/**
 * Merge values into a JSON config inside the instance. Paths come from a remote file,
 * so anything outside the instance or not ending in .json is refused.
 */
function mergeJsonConfig(instDir, rel, values){
    const target = path.resolve(instDir, rel)
    if(!target.startsWith(path.resolve(instDir) + path.sep) || !target.toLowerCase().endsWith('.json') || !isPlainObject(values)){
        logger.warn('Skipping config outside the instance or not JSON: ' + rel)
        return
    }
    let current = {}
    if(fs.existsSync(target)){
        try {
            current = JSON.parse(stripBom(fs.readFileSync(target, 'utf8')))
            if(!isPlainObject(current)) current = {}
        } catch (err) {
            logger.warn(`Could not read ${rel}, rewriting it.`, err)
            current = {}
        }
    }
    fs.ensureDirSync(path.dirname(target))
    fs.writeFileSync(target, JSON.stringify(deepMerge(current, values), null, 2))
}

function pluralThreads(n){
    const m10 = n % 10, m100 = n % 100
    if(m10 === 1 && m100 !== 11) return 'потік'
    if(m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'потоки'
    return 'потоків'
}

const WEAK_GPU = /GMA|Radeon HD|Mobility Radeon|Radeon R[2-5]\b|GeForce [89]\d{2}\b|GeForce (GT |GTS )?[1-7]\d{2}M?\b|\bHD Graphics( [1-5]\d{3})?$/i
const STRONG_GPU = /RTX|GTX 1(0[6-8]0|6[5-6]0)|RX ?[5-9]\d{3}|Arc A[57]/i

const IGNORED_GPU = /SwiftShader|Basic Render|Basic Display|Remote|Virtual|Parsec|DisplayLink|Meta Virtual/i
const DISCRETE_GPU = /NVIDIA|GeForce|Quadro|Radeon|FirePro|Arc/i

/**
 * Names of the graphics adapters. On Windows they come from the system (WMI), because
 * Chromium reports SwiftShader when it disabled GPU acceleration - common on old cards.
 */
function readGpuNames(gpuInfo){
    return new Promise(resolve => {
        const fromChromium = (Array.isArray(gpuInfo?.gpuDevice) ? gpuInfo.gpuDevice : [])
            .map(d => d.deviceString || '')
        if(process.platform !== 'win32'){
            resolve(fromChromium)
            return
        }
        require('child_process').execFile('powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }'],
            { timeout: 8000, windowsHide: true },
            (err, stdout) => {
                const names = err ? [] : String(stdout).split(/\r?\n/).map(x => x.trim()).filter(Boolean)
                resolve(names.length > 0 ? names : fromChromium)
            })
    })
}

/**
 * Look at the computer and suggest a profile id: 'low', 'medium' or 'high'.
 *
 * @param {Object|null} gpuInfo Result of app.getGPUInfo('complete'), may be null.
 * @returns {Promise<{ recommended: string, summary: string }>}
 */
exports.recommendProfile = async function(gpuInfo){
    const memGb = os.totalmem() / 1073741824
    const cpus = os.cpus()
    const threads = cpus.length
    const cpuModel = (cpus[0]?.model || '').replace(/\((R|TM)\)/gi, '').replace(/\s+CPU\s*/i, ' ').replace(/\s+/g, ' ').trim()
    const gpus = (await readGpuNames(gpuInfo)).filter(n => n && !IGNORED_GPU.test(n))
    // With an integrated and a discrete card, the discrete one runs the game.
    const gpu = gpus.find(n => DISCRETE_GPU.test(n)) || gpus[0] || ''

    let recommended = 'medium'
    if(WEAK_GPU.test(gpu) || memGb < 6 || threads <= 4){
        recommended = 'low'
    } else if(STRONG_GPU.test(gpu) && memGb >= 15 && threads >= 8){
        recommended = 'high'
    }

    const parts = []
    if(cpuModel) parts.push(`${cpuModel} (${threads} ${pluralThreads(threads)})`)
    parts.push(`${Math.round(memGb)} ГБ пам'яті`)
    if(gpu) parts.push(gpu)
    return { recommended, summary: parts.join(' · ') }
}
