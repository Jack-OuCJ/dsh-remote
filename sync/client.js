window.__ModuleLoader__.load({
  id: '@local/dsh-remote-sync',
  factory() {
    function install({ connection, sessions, remote }) {
      const lifetime = new AbortController()
      const options = { signal: lifetime.signal }
      let timer, deadline, pending, previous, lastRepair = -Infinity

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

      function resume() {
        cancel()
        schedule(200, true)
      }

      function check(force, retry) {
        if (!visible()) return
        const generation = connection.generation.getSnapshot()
        const binding = current()
        // The built-in loop already owns initial connection and disconnected retries.
        if (!generation || !binding) return schedule(4000)
        const events = binding.eventSource.getSnapshot()
        const view = binding.session.getSnapshot()
        const interval = view.running || view.openState === 'loading' ? 10000 : 25000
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
          const reconnect = repair && valid() && performance.now() - lastRepair >= 30000
          cancel()
          if (reconnect) {
            lastRepair = performance.now()
            connection.reconnect()
          }
          if (!reconnect) schedule(interval)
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
              if (binding.session.getSnapshot().openState !== 'open') return false
              const latest = binding.eventSource.getSnapshot().entries.findLast(item => item.type === 'event')
              const cursor = latest?.event.seq ?? -1
              return cursor < state.cursor || (cursor === state.cursor && binding.session.getSnapshot().running !== state.running)
            }
            if (!behind()) return finish(false)
            // Give already queued events a chance to catch up before replacing the carrier.
            deadline = setTimeout(() => finish(valid() && behind()), 1200)
            ac.abort()
            return
          }
          unavailable()
        }
        void probe().catch(error => {
          if (ac.signal.aborted) return
          if (error?.code === 'gateway/carrier-lost' || error?.name === 'NetworkError') unavailable()
          else finish(false) // Permission or session errors cannot be repaired by recycling the socket.
        })
      }

      document.addEventListener('visibilitychange', resume, options)
      for (const name of ['pageshow', 'focus', 'online']) window.addEventListener(name, resume, options)
      for (const name of ['pagehide', 'offline']) window.addEventListener(name, cancel, options)
      const unsubscribe = connection.generation.subscribe(resume)
      resume()
      return () => { lifetime.abort(); unsubscribe(); cancel(); previous = undefined }
    }

    return {
      inject: ['connection', 'sessions', 'remote', 'remote.session'],
      apply(ctx) {
        if ('dshDesktop' in globalThis || ctx.connection.isLoopback || location.protocol !== 'https:' || !location.hostname.endsWith('.ts.net')) return
        ctx.effect(() => install(ctx), 'remote-sync: foreground session check')
      },
    }
  },
})
