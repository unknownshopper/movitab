import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from 'react-leaflet'
import * as L from 'leaflet'
import { useMemo, useState } from 'react'
import { useMapEvents, Tooltip } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import './App.css'

// Fix de íconos por defecto en Vite (carga de assets)
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png'
import markerIcon from 'leaflet/dist/images/marker-icon.png'
import markerShadow from 'leaflet/dist/images/marker-shadow.png'

L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
})

const center: [number, number] = [17.9892, -92.9475] // Villahermosa, Tabasco

type Poi = {
  id: string
  lat: number
  lng: number
  name: string
  address?: string
  street?: string
  crossStreets?: string[]
  loading?: boolean
}

type Vehicle = {
  id: string
  t: number // 0..1 position along route
  nextStop: number // index in POIs the vehicle is heading to
  dwellUntil?: number // epoch ms when dwell ends
  showTip?: boolean
}

function ClickHandler({ onAdd, geocodeEnabled, nextName }: { onAdd: (poi: Poi) => void; geocodeEnabled: boolean; nextName: () => string }) {
  useMapEvents({
    click: async (e) => {
      const { lat, lng } = e.latlng
      const id = `${lat.toFixed(6)},${lng.toFixed(6)}-${Date.now()}`
      const base: Poi = { id, lat, lng, name: nextName(), loading: geocodeEnabled }
      onAdd(base)
      try {
        if (geocodeEnabled) {
          const url = `/api/nominatim/reverse?format=jsonv2&addressdetails=1&accept-language=es&zoom=18&lat=${lat}&lon=${lng}`
          const res = await fetch(url)
          if (res.ok) {
            const data = await res.json()
            const address = data.display_name as string | undefined
            const addr = data?.address || {}
            let street: string | undefined =
              data?.name ||
              addr.road ||
              addr.pedestrian ||
              addr.residential ||
              addr.neighbourhood ||
              addr.footway ||
              addr.cycleway ||
              addr.path

            // Intentar OSRM nearest para obtener el nombre de la vía más cercana
            try {
              const osrm = await fetch(`/api/osrm/nearest/v1/driving/${lng},${lat}?number=1`)
              if (osrm.ok) {
                const j = await osrm.json()
                const n = j?.waypoints?.[0]?.name as string | undefined
                if (n && n !== 'unnamed' && n !== 'Unnamed Road') {
                  street = street || n
                }
              }
            } catch {}

            // Buscar calles con geometría en Overpass y calcular la más cercana
            let crossStreets: string[] | undefined
            try {
              const overpassQL = `[out:json][timeout:25];way(around:70,${lat},${lng})["highway"];out tags geom;`;
              const query = `data=${encodeURIComponent(overpassQL)}`
              let oRes = await fetch(`/api/overpass/api/interpreter?${query}`)
              if (!oRes.ok) {
                oRes = await fetch(`/api/overpass2/api/interpreter?${query}`)
              }
              if (oRes.ok) {
                const oJson = await oRes.json()
                const ways: any[] = (oJson.elements || []).filter((el: any) => el.type === 'way' && Array.isArray(el.geometry))
                // utilidades
                const toRad = (x: number) => (x * Math.PI) / 180
                const R = 6371000
                const havDist = (a: {lat:number,lng:number}, b: {lat:number,lng:number}) => {
                  const dLat = toRad(b.lat - a.lat)
                  const dLng = toRad(b.lng - a.lng)
                  const la1 = toRad(a.lat)
                  const la2 = toRad(b.lat)
                  const s = Math.sin(dLat/2)**2 + Math.cos(la1)*Math.cos(la2)*Math.sin(dLng/2)**2
                  return 2 * R * Math.asin(Math.sqrt(s))
                }
                const p = { lat, lng }
                let bestName: string | undefined
                let bestD = Infinity
                for (const w of ways) {
                  const name = w?.tags?.name as string | undefined
                  if (!Array.isArray(w.geometry)) continue
                  for (let i = 1; i < w.geometry.length; i++) {
                    const a = w.geometry[i-1]
                    const b = w.geometry[i]
                    // distancia aproximada: min(dist(p,a), dist(p,b))
                    const d = Math.min(havDist(p, {lat:a.lat, lng:a.lon}), havDist(p, {lat:b.lat, lng:b.lon}))
                    if (d < bestD) { bestD = d; bestName = name }
                  }
                }
                if (bestName && (!street || street === 'Unnamed Road' || street === 'unnamed')) {
                  street = bestName
                }
                // cruces aproximados: nombres de otras vías con vértices a <=15m del click
                const nearNames = new Set<string>()
                for (const w of ways) {
                  const name = w?.tags?.name
                  if (!name) continue
                  if (!Array.isArray(w.geometry)) continue
                  for (const g of w.geometry) {
                    const d = havDist(p, {lat:g.lat, lng:g.lon})
                    if (d <= 15) { nearNames.add(name); break }
                  }
                }
                const list = Array.from(nearNames)
                crossStreets = street ? list.filter((n) => n !== street) : list
                if (crossStreets.length === 0) crossStreets = undefined
              }
            } catch {}

            onAdd({ ...base, address, street, crossStreets, loading: false })
          } else {
            onAdd({ ...base, address: 'Sin dirección', loading: false })
          }
        } else {
          onAdd({ ...base, loading: false })
        }
      } catch {
        onAdd({ ...base, address: 'Error de geocodificación', loading: false })
      }
    },
  })
  return null
}

function App() {
  const [pois, setPois] = useState<Poi[]>([])
  const [geocodeEnabled, setGeocodeEnabled] = useState(false)
  const [geoFile, setGeoFile] = useState('routes/ruta01.geojson')
  const [playing, setPlaying] = useState(true)
  const [speedKmh, setSpeedKmh] = useState(25) // velocidad promedio
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [numVehicles, setNumVehicles] = useState(6)
  const [dwellSec, setDwellSec] = useState(3)
  const nextName = () => `pin${String(pois.length + 1).padStart(2, '0')}`
  const [autoFit, setAutoFit] = useState(true)
  const last = useMemo(() => (pois.length ? pois[pois.length - 1] : undefined), [pois])

  const routePoints = useMemo<[number, number][]>(() => pois.map((p) => [p.lat, p.lng] as [number, number]), [pois])
  const routeCumulative = useMemo(() => {
    const r: number[] = [0]
    let sum = 0
    for (let i = 1; i < routePoints.length; i++) {
      const p1 = routePoints[i - 1]
      const p2 = routePoints[i]
      const dist = L.latLng(p1[0], p1[1]).distanceTo(L.latLng(p2[0], p2[1]))
      sum += dist
      r.push(sum)
    }
    return r
  }, [routePoints])

  const routeLength = routeCumulative.length ? routeCumulative[routeCumulative.length - 1] : 0
  const stopFractions = useMemo(() => (
    routeLength > 0 ? routeCumulative.map((s) => s / routeLength) : []
  ), [routeCumulative, routeLength])

  function interpolateAt(t: number): { lat: number; lng: number; bearing: number } | null {
    if (routePoints.length < 2 || routeLength === 0) return null
    const s = t * routeLength
    // localizar segmento por longitud acumulada
    let i = 0
    while (i < routeCumulative.length && routeCumulative[i] < s) i++
    const idx = Math.min(Math.max(0, i), routePoints.length - 2)
    const s0 = idx === 0 ? 0 : routeCumulative[idx - 1]
    const s1 = routeCumulative[idx]
    const segT = Math.min(1, Math.max(0, (s - s0) / Math.max(1e-6, s1 - s0)))
    const [lat0, lng0] = routePoints[idx]
    const [lat1, lng1] = routePoints[idx + 1]
    const lat = lat0 + (lat1 - lat0) * segT
    const lng = lng0 + (lng1 - lng0) * segT
    const bearing = Math.atan2(lng1 - lng0, lat1 - lat0) * (180 / Math.PI)
    return { lat, lng, bearing }
  }

  useMemo(() => {
    if (routePoints.length < 2) { setVehicles([]); return null }
    const count = Math.max(1, numVehicles)
    const v: Vehicle[] = []
    for (let i = 0; i < count; i++) v.push({ id: `veh-${i}`, t: (i / count) % 1, nextStop: 1 })
    setVehicles(v)
    return null
  }, [routeLength, numVehicles])

  useMemo(() => {
    let raf = 0
    let lastTs = 0
    function loop(ts: number) {
      if (!playing || routeLength === 0) { raf = requestAnimationFrame(loop); lastTs = ts; return }
      const dt = lastTs ? (ts - lastTs) / 1000 : 0
      lastTs = ts
      const vms = (speedKmh * 1000) / 3600
      const deltaT = (vms * dt) / routeLength
      setVehicles((prev: Vehicle[]) => prev.map((vv: Vehicle) => {
        // si está en dwell, mantener posición y mostrar tooltip
        if (vv.dwellUntil && ts < vv.dwellUntil) {
          return { ...vv, showTip: true }
        }
        // si acaba de terminar dwell, ocultar tooltip y avanzar al siguiente stop
        if (vv.dwellUntil && ts >= vv.dwellUntil) {
          return { ...vv, dwellUntil: undefined, showTip: false, nextStop: (vv.nextStop + 1) % Math.max(1, stopFractions.length) }
        }
        // avanzar
        let tNext = (vv.t + deltaT) % 1
        // comprobar si cruzó el próximo stop
        const targetFrac = stopFractions[vv.nextStop] ?? 1
        const crossed = vv.t <= targetFrac ? (tNext >= targetFrac) : (tNext < vv.t) // manejamos wrap
        if (stopFractions.length > 0 && crossed) {
          // alinearse al stop y empezar dwell
          return { ...vv, t: targetFrac % 1, dwellUntil: ts + dwellSec * 1000, showTip: true }
        }
        return { ...vv, t: tNext }
      }))
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [playing, speedKmh, routeLength])

  function FitToPois() {
    const map = useMap()
    // Hacer fit solo cuando autoFit es true, así no se interfiere con el zoom manual
    if (autoFit && pois.length > 0) {
      const bounds = L.latLngBounds(pois.map((p) => [p.lat, p.lng]))
      map.fitBounds(bounds, { padding: [30, 30] })
      // desactivar para permitir zoom manual posterior
      setAutoFit(false)
    }
    return null
  }

  async function loadGeoJSON(path: string) {
    try {
      const res = await fetch(`/${path}`)
      if (!res.ok) return
      const gj = await res.json()
      const pts: Poi[] = []
      for (const f of gj.features || []) {
        if (f.geometry?.type === 'Point') {
          const [lng, lat] = f.geometry.coordinates
          const name = f.properties?.name || `pin${String(pts.length + 1).padStart(2, '0')}`
          pts.push({ id: `${lat},${lng}-${Date.now()}-${pts.length}`, lat, lng, name })
        }
      }
      if (pts.length > 0) setPois(pts)
    } catch {}
  }

  function upsertPoi(p: Poi) {
    setPois((prev) => {
      const i = prev.findIndex((x) => x.id === p.id)
      if (i === -1) return [...prev, p]
      const copy = prev.slice()
      copy[i] = { ...prev[i], ...p }
      return copy
    })
  }

  function removePoi(id: string) {
    setPois((prev) => prev.filter((x) => x.id !== id))
  }

  function renamePoi(id: string, name: string) {
    setPois((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p)))
  }

  function undoLast() {
    setPois((prev) => prev.slice(0, -1))
  }

  function clearAll() {
    setPois([])
  }

  function toGeoJSON() {
    const features = [] as any[]
    // Points
    for (const p of pois) {
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
        properties: { name: p.name, street: p.street, address: p.address },
      })
    }
    // LineString
    if (pois.length > 1) {
      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: pois.map((p) => [p.lng, p.lat]) },
        properties: { name: 'ruta' },
      })
    }
    return { type: 'FeatureCollection', features }
  }

  return (
    <div style={{ height: '100vh', width: '100%', margin: 0, padding: 0 }}>
      <MapContainer center={center} zoom={13} style={{ height: '100%', width: '100%' }}>
        <FitToPois />
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        <ClickHandler onAdd={upsertPoi} geocodeEnabled={geocodeEnabled} nextName={nextName} />
        {pois.map((p, idx) => (
          <Marker
            key={p.id}
            position={[p.lat, p.lng]}
            icon={L.divIcon({
              className: 'poi-icon',
              html: `<div class="dot ${idx===0?'start': (idx===pois.length-1?'end':'')}"></div>`,
              iconSize: [18, 18],
              iconAnchor: [9, 18],
              popupAnchor: [0, -18],
            })}
            eventHandlers={{
              click: (e) => {
                // Evitar que el clic en el marcador dispare también el clic en el mapa
                // y vuelva a crear otro punto
                // @ts-ignore
                e.originalEvent?.stopPropagation?.()
                removePoi(p.id)
              },
            }}
          >
            <Popup>
              <div>
                <div><strong>{p.name}</strong></div>
                <div><strong>Coordenadas</strong>: {p.lat.toFixed(6)}, {p.lng.toFixed(6)}</div>
                {p.address && <div style={{ marginTop: 6 }}><strong>Dirección</strong>: {p.address}</div>}
                {p.street && <div style={{ marginTop: 6 }}><strong>Calle</strong>: {p.street}</div>}
                {p.crossStreets && p.crossStreets.length > 0 && (
                  <div style={{ marginTop: 6 }}><strong>Calles que cruzan</strong>: {p.crossStreets.join(', ')}</div>
                )}
              </div>
            </Popup>
          </Marker>
        ))}
        {/* Vehículos animados */}
        {vehicles.map((v) => {
          const pos = interpolateAt(v.t)
          if (!pos) return null
          const svg = `
            <svg width="26" height="26" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" style="transform: rotate(${(pos.bearing)}deg)">
              <g fill="#1abc9c" stroke="#0b5345" stroke-width="1">
                <rect x="3" y="7" width="18" height="9" rx="2" ry="2"/>
                <rect x="5" y="6" width="6" height="3" rx="1" ry="1" fill="#16a085"/>
                <circle cx="7" cy="17" r="2" fill="#2c3e50" />
                <circle cx="17" cy="17" r="2" fill="#2c3e50" />
              </g>
            </svg>`
          const icon = L.divIcon({ className: 'veh', html: svg, iconSize: [26, 26], iconAnchor: [13, 13] })
          const stopName = pois[v.nextStop]?.name
          return (
            <Marker key={v.id} position={[pos.lat, pos.lng]} icon={icon}>
              {v.showTip && stopName && (
                <Tooltip direction="top" offset={[0, -20]} opacity={0.95} permanent>
                  <div style={{ fontSize: 12 }}>
                    <div><b>Parada</b>: {stopName}</div>
                  </div>
                </Tooltip>
              )}
            </Marker>
          )
        })}
        {pois.length > 1 && (
          <Polyline positions={pois.map((p) => [p.lat, p.lng]) as [number, number][]} pathOptions={{ color: '#2ecc71', weight: 4 }} />
        )}
      </MapContainer>
      <div style={{ position: 'absolute', left: 12, bottom: 12, background: 'rgba(0,0,0,0.6)', color: '#fff', padding: '8px 10px', borderRadius: 6, fontSize: 14, zIndex: 1000, boxShadow: '0 2px 8px rgba(0,0,0,0.4)' }}>
        {last ? (
          <div>
            <div><b>Último punto</b>: {last.name}</div>
            <div>Lat: {last.lat.toFixed(6)}</div>
            <div>Lng: {last.lng.toFixed(6)}</div>
            {last.address && <div style={{ marginTop: 4 }}>Dir: {last.address}</div>}
          </div>
        ) : (
          <div>Haz click en el mapa para capturar lat/lng</div>
        )}
      </div>
      <div style={{ position: 'absolute', right: 12, top: 12, background: 'rgba(0,0,0,0.6)', color: '#fff', padding: '8px 10px', borderRadius: 6, fontSize: 13, zIndex: 1000, boxShadow: '0 2px 8px rgba(0,0,0,0.4)' }}>
        <div style={{ marginBottom: 6 }}><b>Geocodificación</b>: {geocodeEnabled ? 'ON' : 'OFF'}</div>
        <button onClick={() => setGeocodeEnabled((v) => !v)} style={{ cursor: 'pointer' }}>Toggle</button>
      </div>
      {/* Sidebar */}
      <div className="sidebar">
        <h3>Ruta (puntos: {pois.length})</h3>
        <div className="row">
          <button className="secondary" onClick={undoLast} disabled={pois.length === 0}>Deshacer último</button>
          <button className="danger" onClick={clearAll} disabled={pois.length === 0}>Borrar todos</button>
        </div>
        <div className="row">
          <button className="secondary" onClick={() => setPois((prev) => [...prev].reverse())} disabled={pois.length < 2}>Invertir ruta</button>
        </div>
        <div className="row">
          <button className="secondary" onClick={() => setAutoFit(true)} disabled={pois.length === 0}>Ajustar ruta</button>
        </div>
        <div className="row">
          <input type="text" value={geoFile} onChange={(e) => setGeoFile(e.target.value)} />
          <button onClick={() => loadGeoJSON(geoFile)}>Cargar</button>
        </div>
        <div className="row">
          <button className="secondary" onClick={() => setPlaying((p) => !p)}>{playing ? 'Pausa' : 'Play'}</button>
          <span>Velocidad</span>
          <input type="range" min="10" max="60" step="5" value={speedKmh} onChange={(e) => setSpeedKmh(Number(e.target.value))} />
          <span>{speedKmh} km/h</span>
        </div>
        <div className="row">
          <span>Vehículos</span>
          <input type="number" min="1" max="20" value={numVehicles} onChange={(e) => setNumVehicles(Math.max(1, Math.min(20, Number(e.target.value))))} />
          <span>Dwell</span>
          <input type="number" min="1" max="30" value={dwellSec} onChange={(e) => setDwellSec(Math.max(1, Math.min(30, Number(e.target.value))))} />
          <span>s</span>
        </div>
        {pois.map((p) => (
          <div className="row" key={p.id}>
            <input type="text" value={p.name} onChange={(e) => renamePoi(p.id, e.target.value)} />
            <button className="danger" onClick={() => removePoi(p.id)}>X</button>
          </div>
        ))}
        <div className="row">
          <button onClick={() => {
            const data = JSON.stringify(toGeoJSON(), null, 2)
            const blob = new Blob([data], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = 'ruta.geojson'
            a.click()
            URL.revokeObjectURL(url)
          }}>Exportar GeoJSON</button>
        </div>
      </div>
    </div>
  )
}

export default App
