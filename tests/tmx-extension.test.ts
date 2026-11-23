// Our .tmx export against the course's Transport Map Editor itself (ftsrg's VS Code extension,
// 2026.4.4). Each map is built in its editor, through the commands its webview sends, and saved
// the way its editor saves; we export the same map; then both files are taken apart and compared,
// down to the zip headers. Only the IDs and the times may differ.
// The extension's code isn't part of this repository. To run these, point TMX_EXTENSION at its
// dist/extension.js (unzip the .vsix), as an absolute path:
//   TMX_EXTENSION=/path/to/extension/dist/extension.js npx vitest run tests/tmx-extension.test.ts
import { createDecipheriv, createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import * as M from '../src/lib/model'
import { fromTmx, toTmx } from '../src/lib/tmx'

const extensionPath = process.env.TMX_EXTENSION

// The bundle, with VS Code's file system stubbed to hold what it writes. The functions it doesn't
// export, by their names in 2026.4.4's bundle: kt a new map, pt a map saved to bytes, Bt bytes
// opened, mn its editor (what the webview talks to)
/* eslint-disable @typescript-eslint/no-explicit-any */
function loadExtension(path: string) {
  const Module = createRequire(import.meta.url)('node:module')
  const files = new Map<string, Uint8Array>()
  const vscode = {
    EventEmitter: class { event = () => ({ dispose() {} }); fire() {} },
    workspace: {
      fs: {
        readFile: async (uri: { path: string }) => files.get(uri.path),
        writeFile: async (uri: { path: string }, data: Uint8Array) => { files.set(uri.path, data) },
      },
    },
  }
  const load = Module._load
  Module._load = function (request: string, ...rest: unknown[]) { return request === 'vscode' ? vscode : load.call(this, request, ...rest) }
  try {
    const m = new Module(path)
    m.filename = path
    m.paths = Module._nodeModulePaths(dirname(path))
    m._compile(`${readFileSync(path, 'utf8')}\n;module.exports.__tmx = { kt, pt, Bt, mn };`, path)
    return { ...m.exports.__tmx as { kt: () => any; pt: (doc: any) => Promise<Uint8Array>; Bt: (bytes: Uint8Array) => Promise<any>; mn: (options: object) => any }, files }
  } finally {
    Module._load = load
  }
}
type Extension = ReturnType<typeof loadExtension>

// The map as made in their editor: "New TMX File" (an empty map, saved at once), opened, its stops
// added, then each line as its UI makes one (from the stop clicked first, then the next ones in
// order), then saved. A line without stops can't be made in its UI; the command allows it
async function theirs(ext: Extension, model: M.Model): Promise<Uint8Array> {
  const uri = { path: `/map-${ext.files.size}.tmx` }
  ext.files.set(uri.path, await ext.pt(ext.kt())) // what the New TMX File command writes
  const editor = ext.mn({ assetsRootUri: {} })
  const document = await editor.openCustomDocument(uri)
  expect(document.data.snapshots).toHaveLength(1) // opened, not silently replaced by an empty map
  const run = (command: string, payload: object) => {
    const result = editor.executeCommand(document.data, command, payload)
    if (!result.success) throw new Error(`${command}: ${result.error}`)
    document.data = result.document // as its webview handler does
    return result.entity
  }
  const stopUuid = new Map(model.stations.map(s => [s.id, run('add-stop', { name: s.name, latitude: s.lat, longitude: s.lon }).uuid]))
  for (const l of model.lines) {
    const [first, ...rest] = l.stops
    const lineUuid = run('add-line', { name: M.tmxLineName(l), color: l.color, initialStopUuid: first && stopUuid.get(first.stationId) }).uuid
    rest.forEach((st, i) => run('add-stop-to-line', { lineUuid, stopUuid: stopUuid.get(st.stationId), afterSequence: i + 1 }))
  }
  await editor.saveCustomDocument(document)
  return ext.files.get(uri.path)!
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// A .tmx taken apart: its envelope, every zip header field that isn't a date, a size or a checksum
// of differing bytes, and every file's text
const KEY = createHash('sha256').update('tmx-global-static-key-v1', 'utf8').digest()
function unpack(file: Uint8Array) {
  const b = Buffer.from(file)
  const ivLen = b.readUInt32BE(5), tagLen = b.readUInt32BE(9), bodyLen = b.readUInt32BE(13)
  const envelope = { magic: b.toString('ascii', 0, 4), version: b[4], ivLen, tagLen, length: b.length - 17 - ivLen - tagLen - bodyLen }
  const decipher = createDecipheriv('aes-256-gcm', KEY, b.subarray(17, 17 + ivLen))
  decipher.setAuthTag(b.subarray(17 + ivLen, 17 + ivLen + tagLen))
  const zip = Buffer.concat([decipher.update(b.subarray(17 + ivLen + tagLen)), decipher.final()])

  const end = zip.length - 22 // the end-of-archive record, last: no archive comment after it
  const eocd = { signature: zip.readUInt32LE(end), disks: [zip.readUInt16LE(end + 4), zip.readUInt16LE(end + 6)], count: zip.readUInt16LE(end + 10), comment: zip.readUInt16LE(end + 20) }
  const entries: { name: string; header: Record<string, number>; text: string }[] = []
  for (let i = 0, at = zip.readUInt32LE(end + 16); i < eocd.count; i++) {
    const nameLen = zip.readUInt16LE(at + 28), extraLen = zip.readUInt16LE(at + 30), commentLen = zip.readUInt16LE(at + 32)
    const local = zip.readUInt32LE(at + 42), size = zip.readUInt32LE(at + 20)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const method = zip.readUInt16LE(at + 10)
    const raw = zip.subarray(start, start + size)
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLen),
      header: {
        madeBy: zip.readUInt16LE(at + 4), needed: zip.readUInt16LE(at + 6), flags: zip.readUInt16LE(at + 8), method,
        extraLen, commentLen, disk: zip.readUInt16LE(at + 34), internal: zip.readUInt16LE(at + 36), external: zip.readUInt32LE(at + 38),
        localSignature: zip.readUInt32LE(local), localNeeded: zip.readUInt16LE(local + 4), localFlags: zip.readUInt16LE(local + 6),
        localMethod: zip.readUInt16LE(local + 8), localExtraLen: zip.readUInt16LE(local + 28), size: zip.readUInt32LE(at + 24),
      },
      text: (method === 8 ? inflateRawSync(raw) : raw).toString('utf8'),
    })
    at += 46 + nameLen + extraLen + commentLen
  }
  return { envelope, eocd, entries }
}

// IDs numbered by first appearance (going through the files in a fixed order, not the zip's), times
// replaced: what's left should be the same file
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g
const FIRST = ['manifest.json', 'current/stops.csv', 'current/lines.csv', 'current/connections.csv', 'history/events.jsonl', 'history/snapshot-index.json']
function normalize(entries: ReturnType<typeof unpack>['entries']) {
  const ids = new Map<string, string>()
  const id = (uuid: string) => { if (!ids.has(uuid)) ids.set(uuid, `<id${ids.size}>`); return ids.get(uuid)! }
  for (const name of FIRST) entries.find(e => e.name === name)?.text.replace(UUID, id)
  return entries.map(e => ({ name: e.name.replace(UUID, id), header: e.header, text: e.text.replace(UUID, id).replace(TIME, '<time>') }))
}

// every time in the history, in the order the editor's flow stamps them: the new map, its empty
// snapshot, each edit, the save, the saved snapshot
function times(entries: ReturnType<typeof unpack>['entries']) {
  const text = (name: string) => entries.find(e => e.name === name)!.text
  const manifest = JSON.parse(text('manifest.json'))
  const snapshots = JSON.parse(text('history/snapshot-index.json')).snapshots
  const events = text('history/events.jsonl').split('\n').filter(Boolean).map(l => JSON.parse(l))
  return [manifest.createdAt, snapshots[0].timestamp, ...events.map(e => e.timestamp), manifest.savedAt, snapshots[1].timestamp].map(Date.parse)
}

// a station at a GPS position (the map's XY follows)
function station(id: number, name: string, lat: number, lon: number) {
  const s = M.makeStation(id, name, 0, 0)
  M.setStationGPS(s, lat, lon)
  return s
}
const line = (id: number, shortName: string, name: string, color: string, stations: number[]): M.Line =>
  ({ id, shortName, name, color, type: 3, stops: stations.map(stationId => ({ stationId, arrival: '', departure: '' })) })
const model = (stations: M.Station[], lines: M.Line[]): M.Model => ({ stations, lines, calendars: [], trips: [] })

// a bigger map, the same every run: stations scattered around Budapest, lines of random stops across them
function grid(stationCount: number, lineCount: number, stopsPerLine: number): M.Model {
  let seed = 7
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const stations = Array.from({ length: stationCount }, (_, i) => station(i + 1, `Stop ${i + 1}`, 47.4 + next() / 10, 19 + next() / 10))
  const lines = Array.from({ length: lineCount }, (_, i) =>
    line(i + 1, `${i + 1}`, `Line ${i + 1}`, M.LINE_COLORS[i % M.LINE_COLORS.length],
      Array.from({ length: stopsPerLine + i }, () => 1 + Math.floor(next() * stationCount)).filter((s, j, all) => s !== all[j - 1])))
  return model(stations, lines)
}

// the Example Models project's maps: each example's arrange, and its expected map if it has one
const EXAMPLES = join(__dirname, '..', 'examples')
const examples = readdirSync(EXAMPLES).filter(f => f.endsWith('.json')).flatMap((file): [string, () => M.Model][] => {
  const tc = M.fromJSON(readFileSync(join(EXAMPLES, file), 'utf8'))
  return [[`${file}, arrange`, () => tc.arrange], ...tc.expected.type === 'model' ? [[`${file}, expected`, () => tc.expected.model] as [string, () => M.Model]] : []]
})

const MAPS: [string, () => M.Model][] = [
  ['the default test case', () => M.defaultTestCase().arrange],
  ['shared stops, names to quote and accents, a line with no stops, a stop on no line', () => model(
    [station(1, 'Deák Ferenc tér', 47.497_912_3, 19.054_456_7), station(2, 'Astoria, "Kossuth"', 47.493_4, 19.062_1),
      station(3, 'Blaha Lujza tér', 47.496_5, 19.070_4), station(4, 'Lima', -12.046_374, -77.042_793), station(5, 'Alone', 0, 0)],
    [line(1, 'M2', 'Déli – Örs', '#FF0000', [1, 2, 3]), line(2, '', 'Night 7', '#0055aa', [3, 2, 4]), line(3, 'E', '', '#00AA55', [])],
  )],
  ['30 stations, 5 lines', () => grid(30, 5, 6)],
  // over 250 edits: the history gets a snapshot every 250 (SNAPSHOT_EVERY), as theirs does
  ['120 stations, 12 lines: snapshots within the history', () => grid(120, 12, 14)],
  ['an empty map', () => model([], [])],
  ['stations and no lines', () => model([station(1, 'A', 47.5, 19.05), station(2, 'B', 47.51, 19.06)], [])],
  ['a one-stop line, a loop, a line there and back', () => model(
    [station(1, 'A', 47.5, 19.05), station(2, 'B', 47.51, 19.06), station(3, 'C', 47.52, 19.04)],
    [line(1, '1', '', '#AABBCC', [2]), line(2, '2', '', '#FF00FF', [1, 2, 3, 1]), line(3, '3', '', '#3355FF', [1, 2, 3, 2, 1])],
  )],
  ['names and coordinates at the edges', () => model(
    [station(1, 'Őrház utca – Űrhajós köz', 85, 179.999_999), station(2, '東京駅 🚇', -85, -179.999_999), station(3, 'x'.repeat(200), 0, 0),
      station(4, ' spaces around ', 47.123_456, 19.000_001), station(5, 'semi;colon\ttab', -0.000_001, 0.000_001)],
    [line(1, 'Ő-1', 'Hosszú név, "idézőjelekkel"', '#abcdef', [1, 2, 3, 4, 5]), line(2, '🚇', '', '#000000', [5, 4])],
  )],
  ...examples,
]

describe.skipIf(!extensionPath)('.tmx export against the Transport Map Editor', () => {
  const ext = extensionPath ? loadExtension(extensionPath) : (null as never)

  for (const [label, make] of MAPS) {
    it(`builds the same file: ${label}`, async () => {
      const map = make()
      const [ours, their] = [unpack(await toTmx(map)), unpack(await theirs(ext, map))]
      expect(ours.envelope).toEqual(their.envelope)
      expect(ours.envelope).toMatchObject({ magic: 'TMX1', version: 1, ivLen: 12, tagLen: 16, length: 0 })
      expect(ours.eocd).toEqual(their.eocd)
      expect(ours.eocd.signature).toBe(0x06054b50)
      // every entry in the same place, with the same headers and, but for IDs and times, the same text
      expect(normalize(ours.entries)).toEqual(normalize(their.entries))
    })

    it(`imports a file their editor saved: ${label}`, async () => {
      const map = make(), read = await fromTmx(await theirs(ext, map))
      expect(read.stations.map(s => [s.name, s.lat, s.lon])).toEqual(map.stations.map(s => [s.name, s.lat, s.lon]))
      const stationName = (m: M.Model, id: number) => m.stations.find(s => s.id === id)!.name
      expect(read.lines.map(l => [l.shortName, l.color, l.stops.map(st => stationName(read, st.stationId))]))
        .toEqual(map.lines.map(l => [M.tmxLineName(l), l.color, l.stops.map(st => stationName(map, st.stationId))]))
    })

    it(`times the history in the editor's order: ${label}`, async () => {
      const map = make()
      const ourTimes = times(unpack(await toTmx(map)).entries), theirTimes = times(unpack(await theirs(ext, map)).entries)
      // theirs never go back (edits can share a millisecond); ours always go forward
      expect(theirTimes.every((t, i) => i === 0 || t >= theirTimes[i - 1])).toBe(true)
      expect(ourTimes.every((t, i) => i === 0 || t > ourTimes[i - 1])).toBe(true)
    })

    it(`opens in their editor, which keeps editing it: ${label}`, async () => {
      const map = make()
      const uri = { path: `/ours-${ext.files.size}.tmx` }
      ext.files.set(uri.path, await toTmx(map))
      const editor = ext.mn({ assetsRootUri: {} })
      const document = await editor.openCustomDocument(uri)
      expect(document.data.snapshots).toHaveLength(2) // ours, not an empty map in its place
      expect(document.data.stops.map((s: { name: string }) => s.name)).toEqual(map.stations.map(s => s.name))
      const first = document.data.stops[0] // moved, or on an empty map a first one added
      const moved = first
        ? editor.executeCommand(document.data, 'update-stop', { stopUuid: first.uuid, latitude: first.latitude + 0.001 })
        : editor.executeCommand(document.data, 'add-stop', { name: 'A', latitude: 47.5, longitude: 19.05 })
      expect(moved.success).toBe(true)
      document.data = moved.document
      await editor.saveCustomDocument(document)
      const again = await ext.Bt(ext.files.get(uri.path)!)
      expect(again.snapshots).toHaveLength(3)
      expect(again.manifest.previousArchiveUuids).toHaveLength(2)
    })
  }
})
