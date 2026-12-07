import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { v4 as uuid } from 'uuid'
import { useSessionStore } from '../../stores/session-store'
import type { DirectoryGroup, EngineId, SessionInfo, WorktreeInfo } from '../../../../shared/types'
import { useAutomationStore } from '../../stores/automation-store'
import { useIsMobile } from '../../hooks/useIsMobile'
import { SidebarView, type DeleteTarget } from './View'
import { cwdToProjectKey } from '../../../../shared/project-key'
import { isCreatedWorktree, worktreeCwdKey } from '../../../../shared/linked-worktree'
import {
  foldForView,
  foldedWorktreeSummary,
  type ViewDirectoryGroup
} from '../../../../shared/worktree-fold'
import { planClaudeProjectDelete } from '../../../../shared/claude-project-delete'
import {
  beginTranscriptPlaceholder,
  ensureTranscriptLoaded,
  isTranscriptLoadInFlight,
  loadClickedSession,
  loadSessionIntoStore,
  opensResident,
  replaceOnClick
} from '../../lib/session-history-load'

/** Lightweight projection of session data needed by the sidebar for structural/display decisions */
type SidebarSessionData = {
  cwd: string
  isWatching: boolean
  firstUserText?: string
  /** The engine the session was born with (the replicated birth event's). */
  selectedEngineId: EngineId
}

/**
 * A session that is in memory but not on disk yet (never spawned, or its
 * transcript not listed yet), as a sidebar row. Its harness comes from
 * `sessionEngines`, the record `createNewSession` writes: without it the row
 * reads as Claude (`SessionItem`'s fallback), which is how a pi session whose
 * first spawn failed showed Claude's logo in Recent (ADR-082 S7b).
 *
 * A session another client or the host created has no `sessionEngines` entry until
 * a model-bearing status arrives; its
 * birth engine, replicated on `session:created`, stands in until then.
 */
function inMemorySessionInfo(
  sessionId: string,
  data: SidebarSessionData,
  engineId: EngineId | undefined,
  projectKey: string
): SessionInfo {
  const now = Date.now()
  return {
    sessionId,
    cwd: data.cwd,
    projectKey,
    title: data.firstUserText || 'New session',
    timestamp: now,
    lastActivityAt: now,
    engineId: engineId ?? data.selectedEngineId ?? 'claude'
  }
}

/** Structural equality for the sidebar session projection — avoids re-renders from unrelated session changes */
function sidebarSessionsEqual(
  a: Record<string, SidebarSessionData>,
  b: Record<string, SidebarSessionData>
): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    const av = a[key],
      bv = b[key]
    if (!bv) return false
    if (
      av.cwd !== bv.cwd ||
      av.isWatching !== bv.isWatching ||
      av.firstUserText !== bv.firstUserText ||
      av.selectedEngineId !== bv.selectedEngineId
    )
      return false
  }
  return true
}

export function Sidebar({
  style,
  onToggleCollapse
}: {
  style?: React.CSSProperties
  onToggleCollapse?: () => void
}): React.JSX.Element {
  const uiFontScale = useSessionStore((s) => s.settings.uiFontScale)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const directories = useSessionStore((s) => s.directories)
  const recentSessionIds = useSessionStore((s) => s.recentSessionIds)
  const pinnedSessionIds = useSessionStore((s) => s.pinnedSessionIds)
  const maxRecentSessions = useSessionStore((s) => s.settings.maxRecentSessions)
  // Narrow projection: only extract fields the sidebar needs for structure/display.
  // Uses ref-based caching to prevent re-renders from streaming text, message updates, etc.
  const sidebarSessionsRef = useRef<Record<string, SidebarSessionData>>({})
  const sidebarSessions = useSessionStore((s) => {
    const result: Record<string, SidebarSessionData> = {}
    for (const [id, sess] of Object.entries(s.sessions)) {
      const firstUser = sess.messages.find((m) => m.role === 'user')
      result[id] = {
        cwd: sess.cwd,
        isWatching: !!sess.isWatching,
        selectedEngineId: sess.selectedEngineId,
        firstUserText: firstUser?.content
          .find((b) => b.type === 'text')
          ?.text?.slice(0, 80)
          ?.replace(/\n/g, ' ')
          ?.trim()
      }
    }
    // Return cached ref if structurally equal — prevents unnecessary re-renders
    if (sidebarSessionsEqual(sidebarSessionsRef.current, result)) {
      return sidebarSessionsRef.current
    }
    sidebarSessionsRef.current = result
    return result
  })
  const createNewSession = useSessionStore((s) => s.createNewSession)
  const switchSession = useSessionStore((s) => s.switchSession)
  const setWatching = useSessionStore((s) => s.setWatching)
  const pinSession = useSessionStore((s) => s.pinSession)
  const unpinSession = useSessionStore((s) => s.unpinSession)
  const removeRecentSession = useSessionStore((s) => s.removeRecentSession)
  const setCustomTitle = useSessionStore((s) => s.setCustomTitle)
  const customTitles = useSessionStore((s) => s.customTitles)
  const reorderPinnedSessions = useSessionStore((s) => s.reorderPinnedSessions)
  const worktreeInfoMap = useSessionStore((s) => s.worktreeInfoMap)
  const hiddenSessionIds = useSessionStore((s) => s.hiddenSessionIds)
  const hiddenProjectKeys = useSessionStore((s) => s.hiddenProjectKeys)
  const hideSession = useSessionStore((s) => s.hideSession)
  const unhideSession = useSessionStore((s) => s.unhideSession)
  const hideProject = useSessionStore((s) => s.hideProject)
  const unhideProject = useSessionStore((s) => s.unhideProject)
  const deleteSessionAction = useSessionStore((s) => s.deleteSession)
  const deleteProjectAction = useSessionStore((s) => s.deleteProject)
  const showWelcome = useSessionStore((s) => s.showWelcome)
  const requestWelcomeBrowse = useSessionStore((s) => s.requestWelcomeBrowse)
  const activeView = useSessionStore((s) => s.activeView)
  const setActiveView = useSessionStore((s) => s.setActiveView)
  const pluginViews = useSessionStore((s) => s.pluginViews)
  const addRecentSession = useSessionStore((s) => s.addRecentSession)
  const sessionEngines = useSessionStore((s) => s.sessionEngines)
  const automationBadge = useAutomationStore((s) => s.notificationBadge)

  const isMobile = useIsMobile()
  // Monotonic token guarding async session selection: clicking slow-loading A
  // then fast-loading B must land on B. Each click bumps the token; a load only
  // commits if it's still the latest (gpt#18 / xhigh#14).
  const selectionTarget = useRef<string | null>(null)
  const [expandedDir, setExpandedDir] = useState<string | null>(null)
  const [worktreesModalCwd, setWorktreesModalCwd] = useState<string | null>(null)
  const [cleanupWorktree, setCleanupWorktree] = useState<{
    sessionId: string
    worktreeInfo: WorktreeInfo
  } | null>(null)
  const [renamingKey, setRenamingKey] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)

  const hiddenSessionSet = useMemo(() => new Set(hiddenSessionIds), [hiddenSessionIds])
  const hiddenProjectSet = useMemo(() => new Set(hiddenProjectKeys), [hiddenProjectKeys])
  const hasAnyHidden = hiddenSessionIds.length > 0 || hiddenProjectKeys.length > 0

  // Find the projectKey for a session from directories. The SESSION's key, not
  // its group's: a transcript cli.js relocated into a worktree's project dir is
  // listed under its home group, so the group key names a dir the file is not in
  // — and `writeCustomTitle` appends, so it would CREATE a stray one-line
  // transcript there.
  const findProjectKey = useCallback(
    (sessionId: string): string | undefined => {
      for (const group of directories) {
        const info = group.sessions.find((s) => s.sessionId === sessionId)
        if (info) return info.projectKey
      }
      return undefined
    },
    [directories]
  )

  // Set custom title in state and persist to JSONL
  const applyTitle = useCallback(
    (sessionId: string, title: string) => {
      setCustomTitle(sessionId, title)
      const projectKey = findProjectKey(sessionId)
      if (projectKey && title) {
        window.api.writeCustomTitle(sessionId, projectKey, title)
      }
    },
    [setCustomTitle, findProjectKey]
  )

  const handleRename = useCallback(
    async (sessionId: string, newTitle: string) => {
      setRenamingKey(null)
      if (newTitle.trim()) {
        applyTitle(sessionId, newTitle.trim())
        return
      }
      // Auto-generate: collect text from session messages
      let session = useSessionStore.getState().sessions[sessionId]
      // If the transcript is not in memory (never loaded, or evicted and idle), load
      // it from disk; a resident or live entry is used as it is.
      if ((await ensureTranscriptLoaded(sessionId)) !== 'resident') {
        session = useSessionStore.getState().sessions[sessionId]
      }
      if (!session) return
      const texts: string[] = []
      let totalLen = 0
      for (let i = session.messages.length - 1; i >= 0; i--) {
        const msg = session.messages[i]
        if (msg.role !== 'user' && msg.role !== 'assistant') continue
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            texts.unshift(block.text)
            totalLen += block.text.length
          }
        }
        if (totalLen >= 1000) break
      }
      let conversationText = texts.join('\n')
      if (conversationText.length > 1000) {
        conversationText = conversationText.slice(-1000)
      }
      if (!conversationText) return
      // Show a temporary "generating..." title
      setCustomTitle(sessionId, 'generating...')
      try {
        const generated = await window.api.generateTitle(conversationText)
        if (generated) {
          applyTitle(sessionId, generated)
        } else {
          // Fallback: kebab slug from first user message
          const firstText = session.messages
            .find((m) => m.role === 'user')
            ?.content.find((b) => b.type === 'text')?.text
          if (firstText) {
            const slug = firstText
              .slice(0, 60)
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, '')
              .trim()
              .replace(/\s+/g, '-')
              .replace(/-+/g, '-')
              .slice(0, 40)
            if (slug) applyTitle(sessionId, slug)
            else setCustomTitle(sessionId, '') // remove temp title
          } else {
            setCustomTitle(sessionId, '') // remove temp title
          }
        }
      } catch (err) {
        window.api.logError('Sidebar', `Auto-generate title failed for ${sessionId}: ${err}`)
        setCustomTitle(sessionId, '') // clear stuck "generating..." title
      }
    },
    [setCustomTitle, applyTitle]
  )

  const handleAutoRename = useCallback(
    (sessionId: string) => {
      handleRename(sessionId, '')
    },
    [handleRename]
  )

  // opencode's sessions are listed from its server (ADR-097 §6, S9), and
  // Antigravity's from ClaudeUI's auxiliary agy process (S6), each refreshed in
  // main in the background. The sidebar opening and the app coming to the
  // front are the moments a stale listing may be refreshed: this nudge is
  // answered from main's cache at once and never awaited — the list renders
  // from `directories`, and a refresh that changed it arrives as ONE
  // `session:directories-changed`.
  useEffect(() => {
    const nudge = (): void => {
      void window.api.listOpencodeSessionsGlobal?.().catch(() => {})
      void window.api.listAntigravitySessionsGlobal?.().catch(() => {})
    }
    nudge()
    window.addEventListener('focus', nudge)
    return () => window.removeEventListener('focus', nudge)
  }, [])

  // NO refresh loop here any more. The three-query merge (Claude JSONL +
  // opencode + pi) and the 30 s poll moved to the MAIN process
  // (`services/sync-seed.ts`), and `session:directories-changed` now CARRIES the
  // merged listing, so `directories` reaches this component through the replica
  // fold like every other replicated slice. What that fixes: the merge used to
  // run per client and be written locally, while canonical held the Claude-only
  // subset — so every `sync-full` force-projected that subset over the merged
  // list and a reconnecting client lost its opencode/pi rows for up to 30 s.

  const handleNewSession = (): void => {
    showWelcome()
    if (isMobile && onToggleCollapse) onToggleCollapse()
  }

  const handleNewSessionDblClick = async (): Promise<void> => {
    // The web client has no native dialog — `pickFolder()` resolves to null and
    // `session:pick-folder` declares `host`, so it is never registered on the
    // remote dispatcher — route to the welcome screen's host-backed browser
    // instead of no-oping (ADR-046).
    if (window.api.platform === 'web') {
      showWelcome()
      requestWelcomeBrowse()
      if (isMobile && onToggleCollapse) onToggleCollapse()
      return
    }
    const folder = await window.api.pickFolder()
    if (folder) {
      const routingId = uuid()
      createNewSession(routingId, folder)
    }
  }

  const handleClickSession = async (info: SessionInfo): Promise<void> => {
    const routingId = info.sessionId
    // Name the selection first, so any in-flight slower load for a prior click sees
    // it moved on after its awaits and bails before committing. A target (not a
    // counter): clicking back to a session whose load is still running re-adopts
    // that load instead of restarting it.
    selectionTarget.current = routingId
    // Already loaded and still resident? An evicted entry that is idle is
    // re-hydrated from disk below, exactly like a never-loaded session. An evicted
    // one that is LIVE is resident: the live fold and `loadResumedTranscript` own it,
    // and a load here would stamp it historical. One whose load is already running
    // counts as resident too: it opens on its loading view and the load lands in it.
    const inMemory = useSessionStore.getState().sessions[routingId]
    if (opensResident(inMemory) || isTranscriptLoadInFlight(routingId)) {
      switchSession(routingId)
      if (isMobile && onToggleCollapse) onToggleCollapse()
      return
    }

    // Navigate first (ADR-102): a placeholder entry renders the loading view while
    // the transcript is read, instead of the sidebar sitting dead for seconds. The
    // per-engine load (opencode / pi / Claude + subagent files) is shared
    // with the post-hydrate reload of the active session.
    const replace = replaceOnClick(inMemory)
    beginTranscriptPlaceholder(info)
    switchSession(routingId)
    // Close drawer on mobile after selecting a session
    if (isMobile && onToggleCollapse) onToggleCollapse()
    // `declined` kept the held transcript (the read failed or came back empty): the
    // entry stays evicted so the next click retries. A failure shows Retry.
    await loadClickedSession(info, {
      isCurrent: () => selectionTarget.current === routingId,
      replace
    })
  }

  const handleDirClick = (projectKey: string): void => {
    setExpandedDir((prev) => (prev === projectKey ? null : projectKey))
  }

  const handleDirDoubleClick = (group: DirectoryGroup): void => {
    const routingId = uuid()
    createNewSession(routingId, group.cwd)
  }

  const handleToggleWatch = (info: SessionInfo): void => {
    const routingId = info.sessionId
    const session = useSessionStore.getState().sessions[routingId]
    if (session?.isWatching) {
      window.api.unwatchSession(routingId)
      setWatching(routingId, false)
    } else {
      // Load the transcript if it is not in memory (an idle evicted entry is resident
      // but empty), then watch the .jsonl file. A resident or live entry is used as is.
      if (!opensResident(session)) {
        void loadSessionIntoStore(info, {
          isCurrent: () => true,
          replace: replaceOnClick(session)
        }).then((result) => {
          if (result === 'skipped') return
          window.api.watchSession(routingId, info.sessionId, info.projectKey, info.cwd)
          setWatching(routingId, true)
        })
      } else {
        window.api.watchSession(routingId, info.sessionId, info.projectKey, info.cwd)
        setWatching(routingId, true)
      }
    }
  }

  const handleRemoveRecent = useCallback(
    (info: SessionInfo) => {
      const worktreeInfo = worktreeInfoMap[info.sessionId]
      // Removal is offered only for worktrees ClaudeUI created (C-S11).
      if (worktreeInfo && isCreatedWorktree(worktreeInfo)) {
        setCleanupWorktree({ sessionId: info.sessionId, worktreeInfo })
      } else {
        removeRecentSession(info.sessionId)
      }
    },
    [worktreeInfoMap, removeRecentSession]
  )

  // Helper to resolve a session ID to a SessionInfo
  const resolveSessionInfo = useCallback(
    (rid: string): SessionInfo | undefined => {
      let info: SessionInfo | undefined
      for (const group of directories) {
        info = group.sessions.find((s) => s.sessionId === rid)
        if (info) break
      }
      if (!info) {
        const data = sidebarSessions[rid]
        if (data) info = inMemorySessionInfo(rid, data, sessionEngines[rid]?.engineId, '')
      }
      // Apply custom title if set
      if (info && customTitles[rid]) {
        info = { ...info, title: customTitles[rid] }
      }
      return info
    },
    [directories, sidebarSessions, customTitles, sessionEngines]
  )

  // Memoize derived lists — only recompute when their inputs change
  const pinnedSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds])

  const pinnedSessions = useMemo(() => {
    const result: SessionInfo[] = []
    for (const rid of pinnedSessionIds) {
      if (!showHidden && hiddenSessionSet.has(rid)) continue
      const info = resolveSessionInfo(rid)
      if (info) result.push(info)
    }
    return result
  }, [pinnedSessionIds, resolveSessionInfo, hiddenSessionSet, showHidden])

  const recentSessions = useMemo(() => {
    const result: SessionInfo[] = []
    for (const rid of recentSessionIds) {
      if (result.length >= maxRecentSessions) break
      if (pinnedSet.has(rid)) continue
      if (!showHidden && hiddenSessionSet.has(rid)) continue
      const info = resolveSessionInfo(rid)
      if (info) result.push(info)
    }
    return result
  }, [
    recentSessionIds,
    maxRecentSessions,
    pinnedSet,
    resolveSessionInfo,
    hiddenSessionSet,
    showHidden
  ])

  const watchingSessions = useMemo(() => {
    const recentSet = new Set(recentSessionIds)
    const result: SessionInfo[] = []
    for (const [rid, data] of Object.entries(sidebarSessions)) {
      if (!data.isWatching) continue
      if (pinnedSet.has(rid) || recentSet.has(rid)) continue
      if (!showHidden && hiddenSessionSet.has(rid)) continue
      const info = resolveSessionInfo(rid)
      if (info) result.push(info)
    }
    return result
  }, [
    sidebarSessions,
    recentSessionIds,
    pinnedSet,
    resolveSessionInfo,
    hiddenSessionSet,
    showHidden
  ])

  const handleHideSession = useCallback(
    (info: SessionInfo) => {
      hideSession(info.sessionId)
    },
    [hideSession]
  )

  const handleDeleteSessionRequest = useCallback((info: SessionInfo) => {
    if (!info.projectKey) return
    setDeleteTarget({
      kind: 'session',
      sessionId: info.sessionId,
      projectKey: info.projectKey,
      title: info.title,
      engineId: info.engineId
    })
  }, [])

  const confirmDelete = useCallback(async (): Promise<void> => {
    if (!deleteTarget) return
    if (deleteTarget.kind === 'session') {
      await deleteSessionAction(
        deleteTarget.sessionId,
        deleteTarget.projectKey,
        deleteTarget.engineId
      )
    } else {
      await deleteProjectAction(deleteTarget.projectKey)
    }
    setDeleteTarget(null)
    // No refresh call: main re-reads the merged listing as part of the delete
    // itself (`handlers-core.deleteSession` / `deleteProject`) and replicates it,
    // so the row disappears on EVERY client rather than only on the one that
    // clicked — and without the Claude-only refetch that used to drop every
    // opencode/pi row here until the next 30 s poll.
  }, [deleteTarget, deleteSessionAction, deleteProjectAction])

  // The sidebar's view of the listing: worktree groups folded into their parent project.
  const foldedDirs = useMemo(() => foldForView(directories), [directories])

  // Sessions of a folded worktree whose own project was hidden before the fold, by that worktree's
  // project key: they stay hidden (and Unhide on one unhides the worktree's project).
  const hiddenWorktreeSessions = useMemo(() => {
    const byId = new Map<string, string>()
    if (hiddenProjectSet.size === 0) return byId
    for (const g of directories) {
      if (g.linkedWorktree?.repoRoot && hiddenProjectSet.has(g.projectKey)) {
        for (const s of g.sessions) byId.set(s.sessionId, g.projectKey)
      }
    }
    return byId
  }, [directories, hiddenProjectSet])

  // The groups with the in-memory (not yet listed) sessions merged in: every session the groups
  // hold, hidden-worktree ones included — what a Delete project covers.
  const allDirs = useMemo(() => {
    // Build set of session IDs already on disk
    const dirSessionIds = new Set<string>()
    for (const group of directories) {
      for (const s of group.sessions) dirSessionIds.add(s.sessionId)
    }

    // A not-yet-listed session belongs to the view group whose directory, or a folded worktree's,
    // it runs in (the same by-directory predicate the delete uses).
    const groupKeyByCwd = new Map<string, string>()
    const claim = (cwd: string, groupKey: string): void => {
      const key = worktreeCwdKey(cwd)
      if (key && !groupKeyByCwd.has(key)) groupKeyByCwd.set(key, groupKey)
    }
    for (const group of foldedDirs) {
      const groupKey = group.projectKey || cwdToProjectKey(group.cwd)
      claim(group.cwd, groupKey)
      for (const w of group.foldedWorktrees ?? []) claim(w.cwd, groupKey)
    }

    // Collect in-memory sessions not yet on disk, grouped by canonical projectKey
    const inMemoryByPk: Record<string, SessionInfo[]> = {}
    for (const [rid, data] of Object.entries(sidebarSessions)) {
      if (dirSessionIds.has(rid) || !data.cwd) continue
      const pk = cwdToProjectKey(data.cwd)
      const info = inMemorySessionInfo(rid, data, sessionEngines[rid]?.engineId, pk)
      const target = groupKeyByCwd.get(worktreeCwdKey(data.cwd)) ?? pk
      if (!inMemoryByPk[target]) inMemoryByPk[target] = []
      inMemoryByPk[target].push(info)
    }

    // Apply custom titles to a session list
    const applyCustomTitles = (sessions: SessionInfo[]): SessionInfo[] =>
      sessions.map((s) =>
        customTitles[s.sessionId] ? { ...s, title: customTitles[s.sessionId] } : s
      )

    // Track which in-memory pkGroups were merged into an existing group
    const mergedPks = new Set<string>()

    // Merge in-memory sessions into existing groups (match by projectKey OR exact cwd)
    const result: ViewDirectoryGroup[] = foldedDirs.map((group) => {
      const pk = group.projectKey || cwdToProjectKey(group.cwd)
      const extra = inMemoryByPk[pk]
      if (!extra) {
        // Also try matching in-memory sessions whose cwd exactly matches this group's cwd
        // (fallback for the case where canonicalization diverges)
        const cwdExtra = Object.entries(inMemoryByPk).find(
          ([, sessions]) => sessions.length > 0 && sessions[0].cwd === group.cwd
        )
        if (!cwdExtra) {
          return { ...group, sessions: applyCustomTitles(group.sessions) }
        }
        const [cwdPk, cwdSessions] = cwdExtra
        mergedPks.add(cwdPk)
        return { ...group, sessions: applyCustomTitles([...cwdSessions, ...group.sessions]) }
      }
      mergedPks.add(pk)
      return { ...group, sessions: applyCustomTitles([...extra, ...group.sessions]) }
    })

    // Create new groups for in-memory sessions that don't match any existing directory
    for (const [pk, extraSessions] of Object.entries(inMemoryByPk)) {
      if (mergedPks.has(pk)) continue
      const cwd = extraSessions[0].cwd
      const folderName = cwd.split(/[\\/]/).pop() || cwd
      result.unshift({
        cwd,
        projectKey: pk,
        folderName,
        sessions: applyCustomTitles(extraSessions)
      })
    }
    return result
  }, [directories, foldedDirs, sidebarSessions, customTitles, sessionEngines])

  // What the Projects list draws: without the sessions of hidden worktrees, unless "show hidden".
  const augmentedDirs = useMemo(() => {
    if (showHidden || hiddenWorktreeSessions.size === 0) return allDirs
    const result: ViewDirectoryGroup[] = []
    for (const group of allDirs) {
      const sessions = group.sessions.filter((s) => !hiddenWorktreeSessions.has(s.sessionId))
      if (sessions.length === group.sessions.length) result.push(group)
      else if (sessions.length > 0) result.push({ ...group, sessions })
    }
    return result
  }, [allDirs, showHidden, hiddenWorktreeSessions])

  // Hidden-session marks for the Projects list: the user's own plus the hidden worktrees'.
  const directoryHiddenSessionSet = useMemo(
    () =>
      hiddenWorktreeSessions.size === 0
        ? hiddenSessionSet
        : new Set([...hiddenSessionSet, ...hiddenWorktreeSessions.keys()]),
    [hiddenSessionSet, hiddenWorktreeSessions]
  )

  // Unhide on a row: the session's own mark, and, when its worktree's project is what hides it, that
  // project (the dimmed row has no other way back now that the worktree group is folded away).
  const handleUnhideSession = useCallback(
    (info: SessionInfo) => {
      unhideSession(info.sessionId)
      const worktreeKey = hiddenWorktreeSessions.get(info.sessionId)
      if (worktreeKey) unhideProject(worktreeKey)
    },
    [hiddenWorktreeSessions, unhideSession, unhideProject]
  )

  const handleDeleteProjectRequest = useCallback(
    (shown: ViewDirectoryGroup) => {
      if (!shown.projectKey) return
      // The group with every session the delete covers, not the drawn one: hidden worktrees'
      // sessions are deleted too.
      const group = allDirs.find((g) => g.projectKey === shown.projectKey) ?? shown
      setDeleteTarget({
        kind: 'project',
        projectKey: group.projectKey,
        folderName: group.folderName,
        sessionCount: group.sessions.length,
        // From the LISTING (`directories`), not the rendered group: that is what
        // main plans from when the delete runs (it folds the same way), and the
        // in-memory rows merged into the rendered group have no file to name yet.
        claudeFiles: planClaudeProjectDelete(directories, group.projectKey),
        synthesized: !!group.synthesized,
        worktrees: foldedWorktreeSummary(directories, group.projectKey)
      })
    },
    [allDirs, directories]
  )

  return (
    <>
      <SidebarView
        style={style}
        platform={window.api.platform}
        uiFontScale={uiFontScale}
        activeSessionId={activeSessionId}
        activeView={activeView}
        pluginViews={pluginViews}
        automationBadge={automationBadge}
        pinnedSessionIds={pinnedSessionIds}
        pinnedSessions={pinnedSessions}
        watchingSessions={watchingSessions}
        recentSessions={recentSessions}
        augmentedDirs={augmentedDirs}
        hiddenSessionSet={hiddenSessionSet}
        directoryHiddenSessionSet={directoryHiddenSessionSet}
        hiddenProjectSet={hiddenProjectSet}
        hasAnyHidden={hasAnyHidden}
        showHidden={showHidden}
        expandedDir={expandedDir}
        renamingKey={renamingKey}
        worktreesModalCwd={worktreesModalCwd}
        deleteTarget={deleteTarget}
        cleanupWorktree={cleanupWorktree}
        onToggleCollapse={onToggleCollapse}
        onNewSession={handleNewSession}
        onNewSessionDblClick={handleNewSessionDblClick}
        onSetActiveView={setActiveView}
        onShowHiddenToggle={() => setShowHidden((v) => !v)}
        onSetRenamingKey={setRenamingKey}
        onClickSession={handleClickSession}
        onToggleWatch={handleToggleWatch}
        onPin={pinSession}
        onUnpin={unpinSession}
        onReorderPinned={reorderPinnedSessions}
        onFinishRename={handleRename}
        onAutoRename={handleAutoRename}
        onRemoveRecent={handleRemoveRecent}
        onDirClick={handleDirClick}
        onDirDoubleClick={handleDirDoubleClick}
        onSessionDoubleClick={(info) => addRecentSession(info.sessionId)}
        onViewWorktrees={(cwd) => setWorktreesModalCwd(cwd)}
        onCloseWorktreesModal={() => setWorktreesModalCwd(null)}
        onHideSession={handleHideSession}
        onUnhideSession={handleUnhideSession}
        onDeleteSession={handleDeleteSessionRequest}
        onHideProject={hideProject}
        onUnhideProject={unhideProject}
        onDeleteProject={handleDeleteProjectRequest}
        onConfirmDelete={confirmDelete}
        onCancelDelete={() => setDeleteTarget(null)}
        onWorktreeCleanupKeep={() => {
          if (cleanupWorktree) {
            removeRecentSession(cleanupWorktree.sessionId)
            setCleanupWorktree(null)
          }
        }}
        onWorktreeCleanupRemove={() => {
          if (cleanupWorktree) {
            // The server forgets the worktree entry itself (a client-side save of the whole map
            // could resurrect entries it already dropped).
            removeRecentSession(cleanupWorktree.sessionId)
            setCleanupWorktree(null)
          }
        }}
        onWorktreeCleanupCancel={() => setCleanupWorktree(null)}
      />
    </>
  )
}
