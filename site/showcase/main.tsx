import type { ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ParallelStage } from './ParallelStage'
import { DragDropStage, DialogStage, ProfilesStage, UploadStage, DevToolsStage } from './BentoStages'
import './showcase.css'

const MOUNTS: Array<[string, ReactElement]> = [
  ['stage-parallel', <ParallelStage />],
  ['stage-drag', <DragDropStage />],
  ['stage-dialog', <DialogStage />],
  ['stage-profiles', <ProfilesStage />],
  ['stage-upload', <UploadStage />],
  ['stage-devtools', <DevToolsStage />],
]

for (const [id, node] of MOUNTS) {
  const el = document.getElementById(id)
  if (!el) continue
  el.textContent = ''
  createRoot(el).render(node)
}
