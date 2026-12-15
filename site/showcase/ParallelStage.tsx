import { Stage } from '../install-demo/kit/stage'
import { Window, Bar } from '../install-demo/kit/window'
import { Badge } from '../install-demo/kit/controls/Badge'
import type { Act } from '../install-demo/kit/act'

type ParState = {
  /** Left background window (Claude Code): scanning full-page screenshot */
  scan: 'idle' | 'scanning' | 'saved'
  /** Right background window (Codex): smooth scrolling MP4 recording */
  scroll: 'top' | 'scrolling' | 'saved'
  /** Completed background jobs counter */
  runs: number
}

const INITIAL: ParState = { scan: 'idle', scroll: 'top', runs: 0 }
const POSTER: ParState = { scan: 'saved', scroll: 'saved', runs: 2 }

async function script(a: Act<ParState>) {
  await a.wait(650)
  a.set({ scan: 'scanning', scroll: 'scrolling' })
  await a.wait(1400)
  a.set({ scan: 'saved', runs: 1 })
  await a.wait(450)
  a.set({ scroll: 'saved', runs: 2 })
  await a.wait(2600)
  a.set({ scan: 'idle', scroll: 'top', runs: 0 })
  await a.wait(650)
}

export function ParallelStage() {
  return (
    <Stage<ParState>
      className="ac-stage"
      theme="dark"
      accent="#2F6BFF"
      width={1040}
      height={470}
      fill
      compact={{ below: 640, width: 358, height: 420 }}
      initial={INITIAL}
      poster={POSTER}
      script={script}
      play="loop"
    >
      {(s, _rect, layout) => {
        if (layout === 'compact') {
          return (
            <>
              {/* Top-left Background Agent 1 — side-by-side with BG #2, zero overlap */}
              <div className="par-win par-win--bg" style={{ left: 10, top: 14, width: 164, height: 144, zIndex: 1 }}>
                <Window
                  url="stripe.com"
                  urlShape="pill"
                  lights="grey"
                  style={{ width: '100%', height: '100%' }}
                >
                  <div className="par-body" style={{ padding: 10, gap: 7, overflow: 'hidden' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                      <span style={{ fontSize: 10.5, color: '#fafafa', fontWeight: 600 }}>Claude</span>
                      <Badge tone="accent">{s.scan === 'saved' ? 'Saved' : 'Scan'}</Badge>
                    </div>
                    <Bar w="82%" />
                    <Bar w="60%" />
                    <div
                      className="par-scan"
                      style={{
                        top: 0,
                        opacity: s.scan === 'scanning' ? 1 : 0,
                        transform: s.scan === 'idle' ? 'translateY(-36px)' : 'translateY(86px)',
                        transition: s.scan === 'idle' ? 'none' : undefined,
                      }}
                    />
                  </div>
                </Window>
              </div>

              {/* Top-right Background Agent 2 — clean gap beside BG #1 */}
              <div className="par-win par-win--bg" style={{ right: 10, top: 14, width: 164, height: 144, zIndex: 2 }}>
                <Window
                  url="linear.app"
                  urlShape="pill"
                  lights="grey"
                  style={{ width: '100%', height: '100%' }}
                >
                  <div className="par-body" style={{ padding: 10, gap: 7, overflow: 'hidden' }}>
                    <div
                      className="par-scroll-track"
                      style={{ transform: s.scroll === 'top' ? 'translateY(0)' : 'translateY(-28px)' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                        <span style={{ fontSize: 10.5, color: '#fafafa', fontWeight: 600 }}>Codex</span>
                        <Badge tone="accent">{s.scroll === 'saved' ? 'MP4' : 'REC'}</Badge>
                      </div>
                      <Bar w="76%" />
                      <Bar w="54%" />
                      <Bar w="68%" />
                    </div>
                  </div>
                </Window>
              </div>

              {/* Foreground User Window front & untouched */}
              <div className="par-win par-win--fg" style={{ left: 14, top: 170, width: 330, height: 224, zIndex: 4 }}>
                <Window
                  url="github.com/acme/pull/42"
                  urlShape="pill"
                  lights="grey"
                  toolbar={<span className="par-tag par-tag--fg"><i className="par-dot par-dot--fg" />You</span>}
                  style={{ width: '100%', height: '100%' }}
                >
                  <div className="par-body">
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#fafafa' }}>Your foreground window</div>
                    <div style={{ fontSize: 12, color: '#a1a1aa' }}>Active tab and OS focus stay locked to you.</div>
                    <div className="par-card"><Bar w="62%" /><Badge tone="neutral">Untouched</Badge></div>
                    <Bar w="74%" />
                  </div>
                </Window>
              </div>

              <div className="par-counter" style={{ bottom: 12 }}>
                <span>Focus steals <b>0</b></span>
                <span style={{ opacity: 0.3 }}>·</span>
                <span>Parallel jobs <b>{s.runs}/2</b></span>
              </div>
            </>
          )
        }

        return (
          <>
            {/* Left Background Window: Claude Code capturing occluded full-page screenshot */}
            <div className="par-win par-win--bg" style={{ left: 20, top: 20, width: 368, height: 320, zIndex: 1 }}>
              <Window
                url="dashboard.stripe.com"
                urlShape="pill"
                lights="grey"
                toolbar={<span className="par-tag"><i className="par-dot" />Claude · BG #1</span>}
                style={{ width: '100%', height: '100%' }}
              >
                <div className="par-body" style={{ overflow: 'hidden' }}>
                  <div className="par-card par-card--hi">
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: '#fafafa' }}>Monthly Revenue</div>
                      <div style={{ fontSize: 11, color: '#8eb0ff', fontFamily: 'var(--ss-mono)' }}>screenshot(&#123; fullPage: true &#125;)</div>
                    </div>
                    <Badge tone="accent">{s.scan === 'saved' ? 'Saved' : s.scan === 'scanning' ? 'Stitching' : 'Ready'}</Badge>
                  </div>
                  <div className="par-card"><Bar w="58%" /><Bar w={42} /></div>
                  <div className="par-card"><Bar w="72%" /><Bar w={36} /></div>
                  <div className="par-card"><Bar w="48%" /><Bar w={48} /></div>
                  <div className="par-card"><Bar w="64%" /><Bar w={38} /></div>
                  <div
                    className="par-scan"
                    style={{
                      top: 0,
                      opacity: s.scan === 'scanning' ? 1 : 0,
                      transform: s.scan === 'idle' ? 'translateY(-36px)' : 'translateY(210px)',
                      transition: s.scan === 'idle' ? 'none' : undefined,
                    }}
                  />
                  <div
                    className="par-pill"
                    style={{
                      left: 12,
                      right: 'auto',
                      opacity: s.scan === 'idle' ? 0.55 : 1,
                      transform: s.scan === 'saved' ? 'translateY(0)' : 'translateY(4px)',
                    }}
                  >
                    <i className="par-dot" />
                    {s.scan === 'saved' ? 'billing.png · 1440×4820' : s.scan === 'scanning' ? 'Capturing occluded…' : 'BG window ready'}
                  </div>
                </div>
              </Window>
            </div>

            {/* Right Background Window: Codex recording smooth scroll MP4 */}
            <div className="par-win par-win--bg" style={{ right: 20, top: 20, width: 368, height: 320, zIndex: 2 }}>
              <Window
                url="linear.app/roadmap"
                urlShape="pill"
                lights="grey"
                toolbar={<span className="par-tag"><i className="par-dot" />Codex · BG #2</span>}
                style={{ width: '100%', height: '100%' }}
              >
                <div className="par-body" style={{ overflow: 'hidden' }}>
                  <div
                    className="par-scroll-track"
                    style={{
                      transform:
                        s.scroll === 'top'
                          ? 'translateY(0px)'
                          : s.scroll === 'scrolling'
                            ? 'translateY(-48px)'
                            : 'translateY(-64px)',
                    }}
                  >
                    <div className="par-card par-card--hi">
                      <span style={{ fontSize: 12, fontWeight: 500, color: '#fafafa' }}>Q4 Release Demo</span>
                      <Badge tone="accent">{s.scroll === 'saved' ? 'MP4 Ready' : 'REC'}</Badge>
                    </div>
                    <div className="par-card"><Bar w="68%" /><Bar w={38} /></div>
                    <div className="par-card"><Bar w="74%" /><Bar w={32} /></div>
                    <div className="par-card"><Bar w="54%" /><Bar w={44} /></div>
                    <div className="par-card"><Bar w="62%" /><Bar w={36} /></div>
                  </div>
                  <div
                    className="par-pill"
                    style={{
                      opacity: s.scroll === 'top' ? 0.55 : 1,
                      transform: s.scroll === 'saved' ? 'translateY(0)' : 'translateY(4px)',
                    }}
                  >
                    <i className="par-dot" />
                    {s.scroll === 'saved' ? 'demo.mp4 · Clean cursor' : s.scroll === 'scrolling' ? 'REC · Smooth scroll' : 'BG window ready'}
                  </div>
                </div>
              </Window>
            </div>

            {/* Center Foreground Window: sits cleanly below both background headers so zero words are occluded */}
            <div className="par-win par-win--fg" style={{ left: '50%', top: 162, width: 420, height: 340, transform: 'translateX(-50%)', zIndex: 5 }}>
              <Window
                url="github.com/acme/web/pull/42"
                urlShape="pill"
                lights="grey"
                tabs={['PR #42 · Active', 'Docs', 'Slack']}
                toolbar={<span className="par-tag par-tag--fg"><i className="par-dot par-dot--fg" />Your Window</span>}
                style={{ width: '100%', height: '100%' }}
              >
                <div className="par-body">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 14, fontWeight: 600, color: '#fafafa' }}>Refactor checkout webhook</span>
                    <Badge tone="neutral">Focus locked</Badge>
                  </div>
                  <div style={{ fontSize: 12.5, color: '#a1a1aa' }}>
                    Same Chrome profile · Your active tab never moves.
                  </div>
                  <div className="par-card">
                    <Bar w="62%" />
                    <span style={{ fontSize: 11, color: '#71717a', fontFamily: 'var(--ss-mono)' }}>+48 −12</span>
                  </div>
                  <Bar w="54%" />
                </div>
              </Window>
            </div>

            {/* Live floating proof pill */}
            <div className="par-counter">
              <span>Profile <b>Personal</b></span>
              <span style={{ opacity: 0.3 }}>·</span>
              <span>OS focus steals <b>0</b></span>
              <span style={{ opacity: 0.3 }}>·</span>
              <span>Background tasks completed <b>{s.runs}/2</b></span>
            </div>
          </>
        )
      }}
    </Stage>
  )
}
