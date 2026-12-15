import { Stage } from '../install-demo/kit/stage'
import { Window, Bar } from '../install-demo/kit/window'
import { Badge } from '../install-demo/kit/controls/Badge'
import type { Act } from '../install-demo/kit/act'

/* ------------------------------------------------------------------ */
/* 1. Native HTML5 Drag & Drop (Kanban card moved with real cursor)    */
/* ------------------------------------------------------------------ */
type DragState = { phase: 'rest' | 'dragging' | 'dropped' }

const DRAG_REST = { x: 420, y: 225 }

async function dragScript(a: Act<DragState>) {
  await a.wait(450)
  await a.move('card-src', { duration: 550 })
  await a.wait(120)
  a.put({ phase: 'dragging' })
  await a.drag('col-dst', undefined, { duration: 760 })
  a.set({ phase: 'dropped' })
  await a.move(DRAG_REST, { duration: 480 })
  await a.wait(1800)
  a.set({ phase: 'rest' })
  await a.wait(450)
}

export function DragDropStage() {
  return (
    <Stage<DragState>
      className="ac-stage-bento"
      theme="dark"
      accent="#2F6BFF"
      width={500}
      height={270}
      fill
      initial={{ phase: 'rest' }}
      poster={{ phase: 'dropped' }}
      cursor={{ at: DRAG_REST, style: 'real', ripple: true }}
      script={dragScript}
      play="loop"
    >
      {(s) => (
        <div style={{ position: 'absolute', left: 24, top: 20, right: 24, bottom: -18 }}>
          <Window url="linear.app/sprint" urlShape="pill" lights="grey" style={{ width: '100%', height: 280 }}>
            <div style={{ position: 'relative' }}>
              <div className="kb-cols">
                <div className="kb-col">
                  <div className="kb-hdr"><span>In Review</span><span>{s.phase === 'dropped' ? 1 : 2}</span></div>
                  {s.phase === 'rest' && (
                    <div className="kb-item" data-target="card-src" data-cursor="hand">
                      <span className="kb-title">Ship parallel windows</span>
                      <span className="kb-meta">AC-142 · HTML5 DnD</span>
                    </div>
                  )}
                  {s.phase === 'dragging' && (
                    <div className="kb-item kb-item--ghost">
                      <span className="kb-title">Ship parallel windows</span>
                      <span className="kb-meta">Dragging…</span>
                    </div>
                  )}
                  <div className="kb-item">
                    <Bar w="78%" />
                    <Bar w="42%" />
                  </div>
                </div>

                <div className={`kb-col ${s.phase === 'dragging' ? 'kb-col--drop' : ''}`} data-target="col-dst">
                  <div className="kb-hdr"><span>Done</span><span>{s.phase === 'dropped' ? 2 : 1}</span></div>
                  {s.phase === 'dropped' && (
                    <div className="kb-item kb-item--done">
                      <span className="kb-title">Ship parallel windows</span>
                      <span className="kb-meta">Dropped · Verified</span>
                    </div>
                  )}
                  <div className="kb-item">
                    <Bar w="66%" />
                    <Bar w="48%" />
                  </div>
                </div>
              </div>

              {/* Floating dragged card — stays parked at destination while fading out so it never snaps backward */}
              <div
                className="kb-floating"
                style={{
                  left: 24,
                  top: 42,
                  opacity: s.phase === 'dragging' ? 1 : 0,
                  transform: s.phase === 'rest' ? 'translate(0, 0)' : 'translate(216px, -4px) rotate(1.2deg)',
                  transition: s.phase === 'rest' ? 'none' : undefined,
                }}
              >
                <div className="kb-title">Ship parallel windows</div>
                <div className="kb-meta" style={{ marginTop: 4 }}>DataTransfer active</div>
              </div>
            </div>
          </Window>
        </div>
      )}
    </Stage>
  )
}

/* ------------------------------------------------------------------ */
/* 2. Dialogs & beforeunload handled cleanly via handle_dialog         */
/* ------------------------------------------------------------------ */
type DialogState = { open: boolean; navigated: boolean }

const DIALOG_REST = { x: 110, y: 215 }

async function dialogScript(a: Act<DialogState>) {
  await a.wait(600)
  await a.move('btn-leave', { duration: 580 })
  await a.click('btn-leave')
  a.set({ open: false, navigated: true })
  await a.move(DIALOG_REST, { duration: 480 })
  await a.wait(1900)
  a.set({ open: true, navigated: false })
  await a.wait(500)
}

export function DialogStage() {
  return (
    <Stage<DialogState>
      className="ac-stage-bento"
      theme="dark"
      accent="#2F6BFF"
      width={500}
      height={270}
      fill
      initial={{ open: true, navigated: false }}
      poster={{ open: true, navigated: false }}
      cursor={{ at: DIALOG_REST, style: 'real', ripple: true }}
      script={dialogScript}
      play="loop"
    >
      {(s) => (
        <div style={{ position: 'absolute', left: 24, top: 20, right: 24, bottom: -18 }}>
          <Window
            url={s.navigated ? 'app.acme.co/dashboard' : 'app.acme.co/settings'}
            urlShape="pill"
            lights="grey"
            style={{ width: '100%', height: 280 }}
          >
            <div className="par-body" style={{ position: 'relative' }}>
              <div className={`dlg-sheet ${s.open ? '' : 'dlg-sheet--off'}`}>
                <div className="dlg-title">Leave site?</div>
                <div className="dlg-desc">Changes you made may not be saved.</div>
                <div className="dlg-btns">
                  <span className="dlg-btn">Cancel</span>
                  <span className="dlg-btn dlg-btn--pri" data-target="btn-leave" data-cursor="hand">Leave</span>
                </div>
              </div>

              <div className="par-card par-card--hi" style={{ opacity: s.open ? 0.35 : 1, transition: 'opacity .25s' }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: '#fafafa' }}>
                  {s.navigated ? 'handle_dialog({ accept: true })' : 'Unsaved form state'}
                </span>
                <Badge tone="accent">{s.navigated ? 'Continued' : 'Dialog caught'}</Badge>
              </div>
              <div className="par-card" style={{ opacity: s.open ? 0.25 : 1 }}><Bar w="72%" /></div>
              <div className="par-card" style={{ opacity: s.open ? 0.25 : 1 }}><Bar w="54%" /></div>
            </div>
          </Window>
        </div>
      )}
    </Stage>
  )
}

/* ------------------------------------------------------------------ */
/* 3. Multi-profile switching + private: true Incognito                */
/* ------------------------------------------------------------------ */
type ProfileState = { active: 'personal' | 'work' | 'private' }

const PROF_REST = { x: 140, y: 210 }

async function profileScript(a: Act<ProfileState>) {
  await a.wait(650)
  await a.move('p-work', { duration: 520 })
  await a.click('p-work')
  a.set({ active: 'work' })
  await a.wait(1050)
  await a.move('p-private', { duration: 520 })
  await a.click('p-private')
  a.set({ active: 'private' })
  await a.move(PROF_REST, { duration: 480 })
  await a.wait(1700)
  a.set({ active: 'personal' })
  await a.wait(450)
}

export function ProfilesStage() {
  return (
    <Stage<ProfileState>
      className="ac-stage-bento"
      theme="dark"
      accent="#2F6BFF"
      width={500}
      height={270}
      fill
      initial={{ active: 'personal' }}
      poster={{ active: 'work' }}
      cursor={{ at: PROF_REST, style: 'real', ripple: true }}
      script={profileScript}
      play="loop"
    >
      {(s) => (
        <div style={{ position: 'absolute', left: 24, top: 20, right: 24, bottom: -18 }}>
          <Window
            url={
              s.active === 'private'
                ? 'Incognito · zero cookies'
                : s.active === 'work'
                  ? 'Work · admin.company.com'
                  : 'Personal · github.com'
            }
            urlShape="pill"
            lights="grey"
            style={{ width: '100%', height: 280 }}
          >
            <div className="par-body">
              <div className="par-card" style={{ width: 214 }}>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, color: '#fafafa' }}>
                    {s.active === 'private' ? 'Private Window' : s.active === 'work' ? 'Work Profile' : 'Personal Profile'}
                  </div>
                  <div style={{ fontSize: 10.5, color: '#8eb0ff', fontFamily: 'var(--ss-mono)', marginTop: 3 }}>
                    {s.active === 'private'
                      ? 'tabs_context({ private: true })'
                      : `select_browser({ browser: "${s.active === 'work' ? 'Work' : 'Personal'}" })`}
                  </div>
                </div>
              </div>
              <Bar w="38%" />
              <Bar w="30%" />

              <div className="prof-pop">
                <div className={`prof-row ${s.active === 'personal' ? 'prof-row--on' : ''}`}>
                  <span>Personal</span>
                  <span className="prof-sub">Signed in</span>
                </div>
                <div className={`prof-row ${s.active === 'work' ? 'prof-row--on' : ''}`} data-target="p-work" data-cursor="hand">
                  <span>Work</span>
                  <span className="prof-sub">Signed in</span>
                </div>
                <div className={`prof-row ${s.active === 'private' ? 'prof-row--on' : ''}`} data-target="p-private" data-cursor="hand">
                  <span>Incognito</span>
                  <span className="prof-sub">private: true</span>
                </div>
              </div>
            </div>
          </Window>
        </div>
      )}
    </Stage>
  )
}

/* ------------------------------------------------------------------ */
/* 4. File Uploads without opening the native OS file picker           */
/* ------------------------------------------------------------------ */
type UploadState = { stage: 'idle' | 'uploading' | 'done' }

async function uploadScript(a: Act<UploadState>) {
  await a.wait(650)
  a.set({ stage: 'uploading' })
  await a.wait(950)
  a.set({ stage: 'done' })
  await a.wait(2200)
  a.set({ stage: 'idle' })
  await a.wait(500)
}

export function UploadStage() {
  return (
    <Stage<UploadState>
      className="ac-stage-bento"
      theme="dark"
      accent="#2F6BFF"
      width={500}
      height={270}
      fill
      initial={{ stage: 'idle' }}
      poster={{ stage: 'done' }}
      script={uploadScript}
      play="loop"
    >
      {(s) => (
        <div style={{ position: 'absolute', left: 24, top: 20, right: 24, bottom: -18 }}>
          <Window url="app.acme.co/assets/upload" urlShape="pill" lights="grey" style={{ width: '100%', height: 280 }}>
            <div className={`up-zone ${s.stage !== 'idle' ? 'up-zone--active' : ''}`}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 500, color: '#fafafa', fontFamily: 'var(--ss-mono)' }}>
                  {s.stage === 'done' ? 'Attached directly to file input' : 'file_upload({ paths: ["q4.pdf"] })'}
                </span>
                <Badge tone="accent">{s.stage === 'done' ? 'Uploaded' : 'No OS picker'}</Badge>
              </div>

              <div className="up-file">
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#e4e4e7' }}>
                  <span style={{ fontFamily: 'var(--ss-mono)' }}>q4.pdf</span>
                  <span style={{ color: '#8eb0ff', fontFamily: 'var(--ss-mono)' }}>
                    {s.stage === 'done' ? '100%' : s.stage === 'uploading' ? '74%' : 'Queued'}
                  </span>
                </div>
                <div className="up-track">
                  <div
                    className="up-fill"
                    style={{ width: s.stage === 'done' ? '100%' : s.stage === 'uploading' ? '74%' : '8%' }}
                  />
                </div>
              </div>
            </div>
          </Window>
        </div>
      )}
    </Stage>
  )
}

/* ------------------------------------------------------------------ */
/* 5. Live DevTools Console & Network Inspection                       */
/* ------------------------------------------------------------------ */
type DevToolsState = { step: 0 | 1 | 2 }

async function devtoolsScript(a: Act<DevToolsState>) {
  await a.wait(650)
  a.set({ step: 1 })
  await a.wait(900)
  a.set({ step: 2 })
  await a.wait(2400)
  a.set({ step: 0 })
  await a.wait(500)
}

export function DevToolsStage() {
  return (
    <Stage<DevToolsState>
      className="ac-stage-bento"
      theme="dark"
      accent="#2F6BFF"
      width={500}
      height={270}
      fill
      initial={{ step: 0 }}
      poster={{ step: 2 }}
      script={devtoolsScript}
      play="loop"
    >
      {(s) => (
        <div style={{ position: 'absolute', left: 24, top: 20, right: 24, bottom: -18 }}>
          <Window title="DevTools · Network & Console" lights="grey" style={{ width: '100%', height: 280 }}>
            <div className="dt-list">
              <div className="dt-row">
                <span className="dt-code">200</span>
                <span>GET /api/session</span>
                <span className="dt-ms">42ms</span>
              </div>
              <div
                className={`dt-row ${s.step >= 1 ? 'dt-row--sel' : ''}`}
                style={{ opacity: s.step >= 1 ? 1 : 0.35, transform: s.step >= 1 ? 'translateY(0)' : 'translateY(4px)' }}
              >
                <span className="dt-code">422</span>
                <span>POST /api/billing/coupon</span>
                <span className="dt-ms">118ms</span>
              </div>
            </div>
            <div
              className="dt-body"
              style={{
                opacity: s.step >= 2 ? 1 : 0,
                transform: s.step >= 2 ? 'translateY(0)' : 'translateY(6px)',
              }}
            >
              {'{ "error": "coupon_expired", "code": "LAUNCH25" }'}
            </div>
          </Window>
        </div>
      )}
    </Stage>
  )
}
