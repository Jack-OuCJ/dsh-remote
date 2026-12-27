window.__ModuleLoader__.load({
  id: '@local/dsh-remote-sync',
  factory(require) {
    const { isRemoteStreamCarrierFailure } = require('@deepseek-ai/dsh-api-gateway/client')
    function install(ctx) {
      const { connection, sessions, remote } = ctx
      const lifetime = new AbortController()
      const options = { signal: lifetime.signal }
      const stallMs = 30000
      const backoff = ms => Math.min(ms * 2, 240000)
      let timer, deadline, pending, previous, opening, lastRepair = -Infinity

      function current() {
        const row = Object.values(sessions.list.getSnapshot().byId).find(r => r.retainedBy.mainView > 0)
        if (!row) return
        const binding = sessions.binding(row.id)
        if (!binding) return
        const view = binding.session.getSnapshot()
        if (view.removed || view.subagent || !['open', 'loading'].includes(view.openState)) return
        return binding
      }

      function cancel() {
        clearTimeout(timer)
        clearTimeout(deadline)
        pending?.abort()
        pending = undefined
      }

      function visible() {
        return !lifetime.signal.aborted && !document.hidden && navigator.onLine !== false
      }

      function schedule(delay, force = false, retry) {
        clearTimeout(timer)
        if (visible()) timer = setTimeout(() => check(force, retry), delay)
      }

      function repairConnection() {
        const now = performance.now()
        if (now - lastRepair < 30000) return false
        if (opening && opening.timeout > stallMs && now - opening.since < opening.timeout
          && opening.generation === connection.generation.getSnapshot()) return false
        lastRepair = now
        connection.reconnect()
        return true
      }

      let listTimer, listTimeout = stallMs
      async function refreshList() {
        const generation = connection.generation.getSnapshot()
        if (!visible() || !generation) return
        // DSH shares a single list request until settlement or generation change.
        const valid = () => listTimer === watchdog && visible() && connection.generation.getSnapshot() === generation
        const watchdog = setTimeout(() => {
          if (!valid()) return
          listTimeout = backoff(listTimeout)
          if (!repairConnection()) listTimer = setTimeout(refreshList, 4000)
        }, listTimeout)
        listTimer = watchdog
        // Once ready, phase stays ready even when a later pull fails without an offline event.
        let delay = 4000
        try {
          await sessions.refresh()
          if (valid() && sessions.list.getSnapshot().phase === 'ready') delay = 60000
        } catch {
          // Retry a rejected read without interrupting the conversation.
        }
        if (!valid()) return
        clearTimeout(watchdog)
        listTimeout = stallMs
        listTimer = setTimeout(refreshList, delay)
      }

      function pause() {
        clearTimeout(listTimer)
        listTimer = undefined
        cancel()
      }

      function resume() {
        pause()
        if (visible()) listTimer = setTimeout(refreshList, 200)
        schedule(200, true)
      }

      function trackOpening(generation, binding, revision) {
        if (!opening || opening.binding !== binding || opening.revision !== revision) {
          opening = { binding, revision, generation, since: performance.now(), timeout: stallMs }
        } else if (opening.generation !== generation) {
          opening = { ...opening, generation, since: performance.now(), timeout: backoff(opening.timeout) }
        }
        return performance.now() - opening.since >= opening.timeout
      }

      function check(force, retry) {
        if (!visible()) return
        const generation = connection.generation.getSnapshot()
        if (!generation) {
          schedule(4000)
          // A suspended page may miss online while DSH is still paused after offline.
          if (navigator.onLine && connection.state.getSnapshot() === 'disconnected') repairConnection()
          return
        }
        const binding = current()
        if (!binding) {
          // Navigation waits for the first workspace frame before restoring the selection.
          const workspace = ctx.get('workspaces')?.list.getSnapshot()
          if (workspace?.phase !== 'pending' || workspace.state !== 'loading') opening = undefined
          else if (trackOpening(generation) && repairConnection()) return
          return schedule(4000)
        }
        const events = binding.eventSource.getSnapshot()
        const view = binding.session.getSnapshot()
        const interval = view.running || view.openState === 'loading' ? 10000 : 25000
        // Gateway keeps an open window visible until its replacement arrives.
        // A large history frame can delay state replies on the same socket.
        const stalled = trackOpening(generation, binding, events.revision)
        if (view.openState === 'loading' && !stalled) return schedule(interval)
        const progressing = previous?.id === binding.sessionId && previous.revision !== events.revision
        previous = { id: binding.sessionId, revision: events.revision }
        if (!force && progressing) return schedule(interval)

        // Observe one state frame on the SAME multiplexed socket as the conversation.
        // A successful HTTP request alone can't prove that this socket is usable.
        const ac = new AbortController()
        pending = ac
        const valid = () => visible() && pending === ac && connection.generation.getSnapshot() === generation && current() === binding
        function finish(repair) {
          if (pending !== ac) return
          const reconnect = repair && valid()
          cancel()
          if (!reconnect || !repairConnection()) schedule(interval)
        }
        function unavailable() {
          if (!valid() || binding.eventSource.getSnapshot() !== events) return finish(false)
          if (retry?.binding === binding && retry.events === events) return finish(true)
          cancel()
          schedule(500, true, { binding, events })
        }
        deadline = setTimeout(unavailable, 5000)
        async function probe() {
          const stream = remote.session.observeState({ sessionId: binding.sessionId }, ac.signal)
          for await (const state of stream) {
            if (!valid()) return finish(false)
            clearTimeout(deadline)
            const behind = () => {
              // The state stream can answer while the separate history stream is stuck.
              if (binding.session.getSnapshot().openState === 'loading') {
                return opening?.revision === binding.eventSource.getSnapshot().revision
              }
              const latest = binding.eventSource.getSnapshot().entries.findLast(item => item.type === 'event')
              const cursor = latest?.event.seq ?? -1
              return cursor < state.cursor || (cursor === state.cursor && binding.session.getSnapshot().running !== state.running)
            }
            if (!behind()) {
              if (binding.session.getSnapshot().openState === 'open') opening.timeout = stallMs
              return finish(false)
            }
            // Give already queued events a chance to catch up before replacing the carrier.
            deadline = setTimeout(() => finish(valid() && behind()), 1200)
            ac.abort()
            return
          }
          unavailable()
        }
        void probe().catch(error => {
          if (ac.signal.aborted) return
          // Host RemoteErrors can carry the same code as a local mux failure.
          if (isRemoteStreamCarrierFailure(error) || error?.name === 'NetworkError') unavailable()
          else finish(false) // Permission or session errors cannot be repaired by recycling the socket.
        })
      }

      document.addEventListener('visibilitychange', resume, options)
      for (const name of ['pageshow', 'focus', 'online']) window.addEventListener(name, resume, options)
      for (const name of ['pagehide', 'offline']) window.addEventListener(name, pause, options)
      const unsubscribe = connection.generation.subscribe(resume)
      resume()
      return () => { lifetime.abort(); unsubscribe(); pause(); previous = undefined }
    }

    return {
      inject: ['connection', 'sessions', 'remote', 'remote:session', 'remoteAccess'],
      apply(ctx) {
        if ('dshDesktop' in globalThis || ctx.connection.isLoopback || location.protocol !== 'https:' || !location.hostname.endsWith('.ts.net')) return
        // The Host still authorizes observeState for the individual Session.
        ctx.remoteAccess.whenAccess('session/list', () => install(ctx))
      },
    }
  },
})
