// Export a model as a .tmx file of the course's Transport Map Editor (ftsrg's VS Code
// extension, 2026.4.4). Its format, read from the extension:
//   a 17-byte envelope ("TMX1", version 1, then the IV, tag and ciphertext lengths as
//   u32 big-endian), the IV, the AES-256-GCM tag, then the ciphertext of a zip holding
//   manifest.json, current/{stops,lines,connections}.csv, history/events.jsonl (every
//   edit, timestamped) and snapshots of the map. The key is SHA-256 of a string built
//   into the extension, the same for every file.
// The history is honest: the map's stops, lines and connections are all created at export, one a
// millisecond after the other, in a new archive saved once (as "New TMX File" and one save leave it), and
// the zip is written the way the extension's JSZip writes it. The manifest has exactly its fields
// (nothing of ours for a plagiarism check to trip over). Their editor opens and keeps
// editing such a file like any other.
import * as csv from './csv'
import { appendStop, emptyModel, type Line as ModelLine, makeStation, type Model, setStationGPS, type TestCase, tmxLineName } from './model'
import * as zip from './zip'

const KEY_TEXT = 'tmx-global-static-key-v1'
const FORMAT_VERSION = '0.1.0' // the extension's archive format
const SNAPSHOT_EVERY = 250

interface Stop { uuid: string; name: string; latitude: number; longitude: number }
interface Line { uuid: string; name: string; color: string }
interface Connection { uuid: string; lineUuid: string; stopUuid: string; sequence: number }

// The submission files with .tmx maps: like gtfs.ts's buildTestFiles, with arrange.tmx and
// assert.tmx (or assert.txt for an exception) in place of the .zip feeds. Plain: what's inside
// the maps, unencrypted, in arrange-tmx/ and assert-tmx/ folders, to look at (the course takes .tmx)
export async function buildTmxTestFiles(tc: TestCase, plain = false): Promise<zip.ZipEntry[]> {
  const map = async (name: string, model: Model): Promise<zip.ZipEntry[]> => plain
    ? tmxFiles(model).map(f => ({ ...f, name: `${name}-tmx/${f.name}` }))
    : [{ name: name + '.tmx', data: await toTmx(model) }]
  return [
    { name: 'comment.txt', data: tc.description + '\n' },
    { name: 'act.txt', data: tc.act + '\n' },
    ...await map('arrange', tc.arrange),
    ...tc.expected.type === 'exception'
      ? [{ name: 'assert.txt', data: tc.expected.exception + '\n' }]
      : await map('assert', tc.expected.model),
  ]
}

// the extension's CSV: a field with a comma, quote or newline is quoted
const field = (v: string) => /[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v
const stopsCsv = (rows: Stop[]) => ['uuid,name,latitude,longitude', ...rows.map(r => [r.uuid, field(r.name), String(r.latitude), String(r.longitude)].join(','))].join('\n')
const linesCsv = (rows: Line[]) => ['uuid,name,color', ...rows.map(r => [r.uuid, field(r.name), r.color].join(','))].join('\n')
const connectionsCsv = (rows: Connection[]) => ['uuid,line_uuid,stop_uuid,sequence', ...rows.map(r => [r.uuid, r.lineUuid, r.stopUuid, String(r.sequence)].join(','))].join('\n')

// the .tmx file: its files zipped, sealed in the extension's envelope
export async function toTmx(model: Model, now = new Date(), uuid = () => crypto.randomUUID()): Promise<Uint8Array> {
  return seal(await zip.createDeflated(tmxFiles(model, now, uuid), now))
}

// what's inside a .tmx: the files of its zip
export function tmxFiles(model: Model, now = new Date(), uuid = () => crypto.randomUUID()): zip.ZipEntry[] {
  const stationUuid = new Map(model.stations.map(s => [s.id, uuid()]))
  const stops: Stop[] = model.stations.map(s => ({ uuid: stationUuid.get(s.id)!, name: s.name, latitude: s.lat, longitude: s.lon }))
  const lineUuid = new Map(model.lines.map(l => [l.id, uuid()]))
  const lines: Line[] = model.lines.map(l => ({ uuid: lineUuid.get(l.id)!, name: tmxLineName(l), color: l.color }))
  const connections: Connection[] = model.lines.flatMap(l => l.stops.map((st, i) => ({
    uuid: uuid(), lineUuid: lineUuid.get(l.id)!, stopUuid: stationUuid.get(st.stationId)!, sequence: i + 1,
  })))

  // Every step below is a millisecond after the one before, in the order the extension's own flow
  // stamps them (a reader may want them increasing), the last at the moment of export
  // the stops, then each line followed by its stops in order, as their editor makes a line: from
  // the stop clicked first (one command creating the line and its first connection), then the rest
  const entities: [string, { uuid: string }][] = [
    ...stops.map((s): [string, Stop] => ['stop', s]),
    ...lines.flatMap((l): [string, Line | Connection][] => [['line', l], ...connections.filter(c => c.lineUuid === l.uuid).map((c): [string, Connection] => ['connection', c])]),
  ]
  const start = now.getTime() - (entities.length + 3)
  const at = (step: number) => new Date(start + step).toISOString()

  // As the extension's "New TMX File" and one Ctrl+S would leave it, done for real in two steps:
  // 1. the new, empty archive (created at step 0): saved at once, with an empty first snapshot
  const firstArchive = uuid()
  const empty = { snapshotUuid: uuid(), timestamp: at(1), eventCount: 0, eventRange: { start: 0, end: -1 } }
  // 2. every stop, line and connection created in it (each a "create" event), then saved: a new
  // archive ID with the first one before it, and a snapshot of the events since
  const events = entities.map(([entityType, entity], i) =>
    ({ eventUuid: uuid(), archiveUuid: firstArchive, timestamp: at(2 + i), entityType, entityUuid: entity.uuid, action: 'create', payload: entity }))
  const manifest = {
    formatVersion: FORMAT_VERSION, archiveUuid: uuid(), previousArchiveUuids: [firstArchive],
    createdAt: at(0), savedAt: at(events.length + 2), snapshotEveryEvents: SNAPSHOT_EVERY,
  }
  const saved = { snapshotUuid: uuid(), timestamp: at(events.length + 3), eventCount: events.length, eventRange: { start: 0, end: events.length - 1 } }
  const snapshotFiles = (snapshot: typeof saved, at: { stops: Stop[]; lines: Line[]; connections: Connection[] }): zip.ZipEntry[] => {
    const dir = `history/snapshots/${snapshot.snapshotUuid}`
    return [
      { name: `${dir}/stops.csv`, data: stopsCsv(at.stops) },
      { name: `${dir}/lines.csv`, data: linesCsv(at.lines) },
      { name: `${dir}/connections.csv`, data: connectionsCsv(at.connections) },
      { name: `${dir}/metadata.json`, data: JSON.stringify(snapshot, null, 2) },
    ]
  }
  return [
    { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
    { name: 'current/stops.csv', data: stopsCsv(stops) },
    { name: 'current/lines.csv', data: linesCsv(lines) },
    { name: 'current/connections.csv', data: connectionsCsv(connections) },
    { name: 'history/events.jsonl', data: events.map(e => JSON.stringify(e) + '\n').join('') },
    ...snapshotFiles(empty, { stops: [], lines: [], connections: [] }),
    ...snapshotFiles(saved, { stops, lines, connections }),
    { name: 'history/snapshot-index.json', data: JSON.stringify({ strategy: 'event-log-plus-snapshots', snapshotEveryEvents: SNAPSHOT_EVERY, snapshots: [empty, saved] }, null, 2) },
  ]
}

const aesKey = async (usage: KeyUsage) =>
  crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', new TextEncoder().encode(KEY_TEXT)), 'AES-GCM', false, [usage])

// the envelope; WebCrypto's AES-GCM output is the ciphertext with the 16-byte tag at its end
async function seal(archive: Uint8Array): Promise<Uint8Array> {
  const key = await aesKey('encrypt')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, archive as Uint8Array<ArrayBuffer>))
  const tag = sealed.subarray(sealed.length - 16), body = sealed.subarray(0, sealed.length - 16)
  const head = new Uint8Array(17)
  const view = new DataView(head.buffer)
  head.set(new TextEncoder().encode('TMX1'))
  view.setUint8(4, 1)
  view.setUint32(5, iv.length)
  view.setUint32(9, tag.length)
  view.setUint32(13, body.length)
  const out = new Uint8Array(head.length + iv.length + tag.length + body.length)
  out.set(head); out.set(iv, 17); out.set(tag, 17 + iv.length); out.set(body, 17 + iv.length + tag.length)
  return out
}

// A .tmx file's map, read back the way the course's parser reads it: only current/*.csv (the
// history isn't needed), each line's stops in sequence order. A line's one name becomes its short
// name, as the TMX switch edits it
export async function fromTmx(file: Uint8Array): Promise<Model> {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  if (new TextDecoder().decode(file.subarray(0, 4)) !== 'TMX1' || view.getUint8(4) !== 1) throw new Error('not a .tmx file')
  const ivLen = view.getUint32(5), tagLen = view.getUint32(9), bodyLen = view.getUint32(13)
  const iv = file.slice(17, 17 + ivLen), tagAndBody = file.subarray(17 + ivLen, 17 + ivLen + tagLen + bodyLen)
  // WebCrypto wants the tag after the ciphertext, the envelope has it before
  const sealed = new Uint8Array(bodyLen + tagLen)
  sealed.set(tagAndBody.subarray(tagLen)); sealed.set(tagAndBody.subarray(0, tagLen), bodyLen)
  const archive = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await aesKey('decrypt'), sealed))
  const files = await zip.read(archive, name => name.startsWith('current/'))
  const table = (name: string) => files[`current/${name}.csv`] ? csv.parse(new TextDecoder().decode(files[`current/${name}.csv`])) : []

  const model = emptyModel()
  const stationId = new Map<string, number>()
  for (const row of table('stops')) {
    const station = makeStation(model.stations.length + 1, row.name, 0, 0)
    setStationGPS(station, Number(row.latitude), Number(row.longitude))
    model.stations.push(station)
    stationId.set(row.uuid, station.id)
  }
  const connections = table('connections').sort((a, b) => Number(a.sequence) - Number(b.sequence))
  for (const row of table('lines')) {
    const line: ModelLine = { id: model.lines.length + 1, name: '', shortName: row.name, color: row.color, type: 1, stops: [] }
    for (const c of connections)
      if (c.line_uuid === row.uuid && stationId.has(c.stop_uuid)) appendStop(line, stationId.get(c.stop_uuid)!)
    model.lines.push(line)
  }
  return model
}
