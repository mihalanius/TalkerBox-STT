/**
 * Talker Voice — кнопка микрофона в строке инструментов композера.
 *
 * Запись идёт в локальном сервисе (Python + sounddevice + GigaAM-v4 ONNX),
 * здесь кнопка, таймер, WebSocket, вставка текста через штатный InputActions
 * и маленький диалог «добавить слово в словарь».
 *
 *    клик                 — начать / остановить диктовку
 *    правый клик (слово выделено) — добавить выделенное слово в словарь
 */
window.__ModuleLoader__.load({
  id: '@local/talker-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // панель рисуем прямо в body: внутри композера position:fixed ведёт себя странно
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (reactDom && typeof reactDom.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      // портала нет — отрисуем внутри
    }
    const PORT = 8770
    // Тишина в эфире — это норма: человек думает или молчит. Связь считаем потерянной,
    // только если сервис молчит 30 с (он шлёт heartbeat раз в 2 с).
    const SILENCE_MS = 30000

    function notify(actions, level, text) {
      try {
        if (actions && actions.notify) actions.notify(level, text)
        else if (typeof console !== 'undefined') console.warn('[talker-voice] ' + text)
      } catch {
        // уведомление не критично
      }
    }

    function clock(seconds) {
      const total = Math.max(0, Math.floor(seconds))
      const mm = String(Math.floor(total / 60)).padStart(2, '0')
      const ss = String(total % 60).padStart(2, '0')
      return mm + ':' + ss
    }

    function selectedText() {
      try {
        return (window.getSelection() || '').toString().trim()
      } catch {
        return ''
      }
    }

    /** Элемент, у которого сейчас каретка: сначала выделение, потом активный элемент, потом редактор. */
    function caretElement() {
      try {
        const selection = window.getSelection()
        if (selection && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0)
          let node = range.endContainer
          if (node && node.nodeType === 3) node = node.parentElement
          if (node && node.nodeType === 1) return node
        }
      } catch {
        // выделение недоступно — падаем на активный элемент
      }
      let element = document.activeElement
      if (!element || element === document.body) {
        element = document.querySelector('[contenteditable="true"], textarea')
      }
      return element || null
    }

    /** Программная вставка не двигает редактор — просим каретку показаться и опускаем контейнеры. */
    function scrollEditorToCaret() {
      const element = caretElement()
      if (!element) return false
      try {
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } catch {
        // не критично
      }
      let node = element
      for (let depth = 0; depth < 12 && node; depth += 1) {
        if (node.scrollHeight - node.clientHeight > 4) {
          node.scrollTop = node.scrollHeight
          break
        }
        node = node.parentElement
      }
      try {
        const doc = document.scrollingElement
        if (doc && doc.scrollHeight - doc.clientHeight > 4) {
          doc.scrollTop = doc.scrollHeight
        }
      } catch {
        // документ не прокручивается
      }
      return true
    }

    function scheduleScroll() {
      try {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => setTimeout(scrollEditorToCaret, 0))
        } else {
          setTimeout(scrollEditorToCaret, 30)
        }
      } catch {
        // прокрутка не критична
      }
    }

    function MicIcon(props) {
      const color = props.color || '#767676'
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 16,
          height: 16,
          'aria-hidden': true,
          style: { display: 'block', pointerEvents: 'none' },
        },
        h('path', {
          d: 'M8 1.6a2.4 2.4 0 0 1 2.4 2.4v3.2a2.4 2.4 0 1 1-4.8 0V4A2.4 2.4 0 0 1 8 1.6Z',
          fill: color,
        }),
        h('path', {
          d: 'M3.6 7.2v.6a4.4 4.4 0 0 0 8.8 0v-.6',
          fill: 'none',
          stroke: color,
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M8 12.4v2M5.6 14.4h4.8',
          fill: 'none',
          stroke: color,
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
      )
    }

    function WindowsSoundIcon(props) {
      const size = props && props.size ? props.size : 16
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          style: { display: 'block', flex: '0 0 auto', pointerEvents: 'none' },
        },
        h('path', { d: 'M3 9.2h4.2L13 5.2v13.6l-5.8-4H3z', fill: '#000000' }),
        h('path', {
          d: 'M16.1 8.7c1.1 1 1.7 2.1 1.7 3.3s-.6 2.3-1.7 3.3',
          fill: 'none', stroke: '#8f8f8f', strokeWidth: 1.6, strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M18.6 6.3c1.8 1.7 2.8 3.6 2.8 5.7s-1 4-2.8 5.7',
          fill: 'none', stroke: '#b0b0b0', strokeWidth: 1.4, strokeLinecap: 'round',
        })
      )
    }

    function MicButton(props) {
      const actions = props.inputActions
      const draft = typeof props.useInput === 'function'
        ? props.useInput(state => state.draft)
        : ''
      // 'sending' — сообщение уходит в чат; это единственный честный признак отправки
      const inputPhase = typeof props.useInput === 'function'
        ? props.useInput(state => state.phase)
        : 'plain'
      const [recording, setRecording] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [elapsed, setElapsed] = React.useState(0)
      const [phase, setPhase] = React.useState('idle')   // idle | warming | live
      const [dictOpen, setDictOpen] = React.useState(false)
      const [dictWrong, setDictWrong] = React.useState('')
      const [dictRight, setDictRight] = React.useState('')
      const [dictBusy, setDictBusy] = React.useState(false)
      const socketRef = React.useRef(null)
      const baseRef = React.useRef('')
      const textRef = React.useRef('')
      const lastMsgRef = React.useRef(0)
      const closingRef = React.useRef(false)
      const startedAtRef = React.useRef(0)
      const boxRef = React.useRef(null)
      const micButtonRef = React.useRef(null)
      const micMenuRef = React.useRef(null)
      const lastSelectionRef = React.useRef({ text: '', at: 0 })
      const lastOpenAtRef = React.useRef(0)
      const openRef = React.useRef(null)
      const stopRef = React.useRef(null)
      const startRef = React.useRef(null)
      const submittedRef = React.useRef(false)   // сообщение отправлено во время записи
      const stopIntentRef = React.useRef(false)  // остановку уже начали сами
      const submitAfterStopRef = React.useRef(false)  // Enter: остановиться и сразу отправить
      const lastSpaceAtRef = React.useRef(0)          // двойной Space — повторный запуск
      const awaitingResetRef = React.useRef(false)    // ждём подтверждения сброса от сервиса
      const dictationRef = React.useRef(false)   // в поле есть текст, вставленный диктовкой
      const dictOpenRef = React.useRef(false)
      const recordingRef = React.useRef(false)
      const draftRef = React.useRef('')

      // Браузер может сбросить выделение к моменту правого клика — запоминаем его заранее
      React.useEffect(() => {
        const remember = () => {
          const text = selectedText()
          if (text) lastSelectionRef.current = { text, at: Date.now() }
        }
        document.addEventListener('selectionchange', remember)
        document.addEventListener('mouseup', remember, true)
        return () => {
          document.removeEventListener('selectionchange', remember)
          document.removeEventListener('mouseup', remember, true)
        }
      }, [])

      // Правый клик по нашему блоку слушаем на window в capture-фазе: так мы срабатываем
      // раньше собственного меню DSH, которое иначе съедает событие и диалог не открывается.
      React.useEffect(() => {
        const handler = event => {
          const box = boxRef.current
          if (!box || !box.contains(event.target)) return
          event.preventDefault()
          event.stopPropagation()
          const now = Date.now()
          if (now - lastOpenAtRef.current < 300) return
          lastOpenAtRef.current = now
          if (openRef.current) openRef.current(event)
        }
        window.addEventListener('contextmenu', handler, true)
        return () => window.removeEventListener('contextmenu', handler, true)
      }, [])
      const [mics, setMics] = React.useState([])
      const [micId, setMicId] = React.useState(null)
      const [micInfo, setMicInfo] = React.useState({ currentName: '', storedName: '' })
      const [micOpen, setMicOpen] = React.useState(false)
      const [micMenuPos, setMicMenuPos] = React.useState({ left: 0, top: 0, width: 0 })

      React.useEffect(() => () => {
        closingRef.current = true
        try {
          if (socketRef.current) socketRef.current.close()
        } catch {
          // соединение уже закрыто
        }
      }, [])

      React.useEffect(() => {
        if (!micOpen) return undefined
        const onDown = event => {
          const button = micButtonRef.current
          const menu = micMenuRef.current
          if (button && button.contains(event.target)) return
          if (menu && menu.contains(event.target)) return
          setMicOpen(false)
        }
        const onKey = event => {
          if (event.key === 'Escape') setMicOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [micOpen])

      React.useEffect(() => {
        if (recording) setMicOpen(false)
      }, [recording])

      // секундомер диктовки
      React.useEffect(() => {
        if (!recording) return undefined
        const timer = setInterval(() => {
          setElapsed((Date.now() - startedAtRef.current) / 1000)
        }, 500)
        return () => clearInterval(timer)
      }, [recording])

      // сторож: сервис замолчал посреди диктовки
      React.useEffect(() => {
        if (!recording) return undefined
        const timer = setInterval(() => {
          if (Date.now() - lastMsgRef.current > SILENCE_MS) {
            notify(actions, 'error', 'связь с сервисом распознавания потерялась — запись остановлена')
            try {
              if (socketRef.current) socketRef.current.close()
            } catch {
              // уже закрыт
            }
          }
        }, 2000)
        return () => clearInterval(timer)
      }, [recording, actions])

      // список микрофонов и выбор устройства
      const applyDevices = d => {
        setMics(Array.isArray(d.devices) ? d.devices : [])
        setMicId(d.current != null ? d.current : null)
        setMicInfo({
          currentName: d.current_name || '',
          storedName: d.stored_name || '',
        })
      }

      // Сервис может подниматься дольше интерфейса — пробуем несколько раз,
      // иначе список устройств остаётся пустым и выпадающий выбор пропадает.
      React.useEffect(() => {
        let alive = true
        let attempts = 0
        const attempt = () => {
          if (!alive) return
          fetch('http://127.0.0.1:' + PORT + '/devices')
            .then(r => r.json())
            .then(d => {
              if (!alive) return
              applyDevices(d)
              const empty = !Array.isArray(d.devices) || d.devices.length === 0
              if (empty && attempts < 12) {
                attempts += 1
                setTimeout(attempt, 800)
              }
            })
            .catch(() => {
              if (!alive) return
              if (attempts < 12) {
                attempts += 1
                setTimeout(attempt, 800)
              }
            })
        }
        attempt()
        return () => { alive = false }
      }, [])

      const refreshMics = () => {
        fetch('http://127.0.0.1:' + PORT + '/devices')
          .then(r => r.json())
          .then(applyDevices)
          .catch(() => {})
      }

      const chooseMic = value => {
        setMicOpen(false)
        const item = mics.find(entry => String(entry.index) === String(value))
        const id = item ? item.index : value
        const source = (item && item.source) || 'mic'
        const name = item ? item.name : ''
        setMicId(id)
        setMicInfo(prev => ({ ...prev, storedName: name, currentName: name }))
        fetch('http://127.0.0.1:' + PORT + '/mic', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device: id, name, source }),
        }).catch(() => {})
      }

      // Цвета устройств: смена микрофона силами Windows сразу видна в списке
      // Цвет и метка устройства: фон в списке браузер перекрывает подсветкой,
      // поэтому цвет дублируется кружочком в тексте — его видно всегда.
      const MIC_KNOWN = [
        { test: t => t.includes('системный звук'),
          bg: '#ffeb3b', fg: '#000000', border: '#d4b106', mark: '🔊\uFE0E' },      // системный вывод
        { test: t => t.includes('realtek'),
          bg: '#b9d4ff', fg: '#0b2f5c', border: '#5b8fd6', mark: '🔵' },      // голубой
        { test: t => ['цифров', 'digital', 'spdif', 'cx31993', 'hifi', 'dac']
            .some(key => t.includes(key)),
          bg: '#a6e8a6', fg: '#0f4d12', border: '#3fa03f', mark: '🟢' },      // зелёный
        { test: t => t.includes('usb'),
          bg: '#ffc2dc', fg: '#6b1238', border: '#e06a9e', mark: '🩷' },      // розовый
      ]
      const MIC_EXTRA = [
        { bg: '#e3d9ff', fg: '#3b2a6b', border: '#a48be0', mark: '🟣' },      // лавандовый
        { bg: '#ffe0b3', fg: '#5a3a08', border: '#e0a95b', mark: '🟠' },      // персиковый
        { bg: '#fff4b3', fg: '#5a4a08', border: '#d6c454', mark: '🟡' },      // лимонный
        { bg: '#ffd6c9', fg: '#6b2410', border: '#e0917e', mark: '🔴' },      // коралловый
        { bg: '#f0e6d2', fg: '#4a3a20', border: '#c9b48c', mark: '🟤' },      // песочный
        { bg: '#e6e6e6', fg: '#333333', border: '#bdbdbd', mark: '⚫' },      // серый
      ]
      const MIC_NEUTRAL = { bg: '#f4f4f2', fg: '#3c3c3c', border: '#dcdcd8', mark: '⚪' }

      /** Подпись устройства без слова «Микрофон» и лишних скобок: «Микрофон (USB Audio Device)» → «USB Audio Device». */
      const micLabel = name => {
        let text = String(name || '').trim()
        if (/^системный звук:/i.test(text)) {
          return 'Система: ' + text.replace(/^системный звук:\s*/i, '').trim()
        }
        const inside = text.match(/^[^(]*\((.+)\)\s*$/)
        if (inside) text = inside[1]
        text = text.replace(/^(микрофон|microphone|mic)\s+/i, '').trim()
        return text || String(name || '').trim()
      }

      /** Цвета всех устройств: известные фиксированы, остальным — свободные из палитры. */
      const micColors = devices => {
        const map = new Map()
        const used = new Set()
        let extra = 0
        for (const item of devices) {
          const name = String(item.name || '').toLowerCase()
          const known = MIC_KNOWN.find(rule => rule.test(name))
          let color
          if (known) {
            color = known
          } else {
            while (extra < MIC_EXTRA.length && used.has(MIC_EXTRA[extra].bg)) extra += 1
            color = MIC_EXTRA[extra % MIC_EXTRA.length]
            extra += 1
          }
          used.add(color.bg)
          map.set(String(item.index), color)
        }
        return map
      }

      const fullText = text => {
        const base = baseRef.current
        return base ? (text ? base + ' ' + text : base) : text
      }

      const replaceDraft = text => {
        if (!actions) return
        try {
          actions.setDraft(fullText(text))
          if (actions.focus) actions.focus()
          scheduleScroll()
        } catch (error) {
          notify(actions, 'error', 'не удалось вставить текст: ' + error)
        }
      }

      const writeText = next => {
        const previous = textRef.current
        textRef.current = next
        if (next) dictationRef.current = true
        if (!actions) return
        if (previous && next.startsWith(previous)) {
          const delta = next.slice(previous.length)
          if (!delta) return
          try {
            const span = actions.captureInsertion()
            if (actions.insertText(delta, span)) {
              if (actions.focus) actions.focus()
              scheduleScroll()
              return
            }
          } catch {
            // падать нельзя — уходим в замену целиком
          }
        }
        replaceDraft(next)
      }

      const finish = () => {
        const socket = socketRef.current
        socketRef.current = null
        closingRef.current = true
        try {
          if (socket) socket.close()
        } catch {
          // уже закрыт
        }
        setRecording(false)
        setBusy(false)
        setPhase('idle')
      }

      const start = () => {
        if (busy || recording) return
        setBusy(true)
        submittedRef.current = false
        stopIntentRef.current = false
        submitAfterStopRef.current = false
        lastSpaceAtRef.current = 0
        awaitingResetRef.current = false
        closingRef.current = false
        baseRef.current = (draft || '').trimEnd()
        textRef.current = ''
        startedAtRef.current = Date.now()
        lastMsgRef.current = Date.now()
        setElapsed(0)
        let socket
        try {
          socket = new WebSocket('ws://127.0.0.1:' + PORT + '/stream')
        } catch (error) {
          setBusy(false)
          notify(actions, 'error', 'не удалось подключиться к сервису распознавания')
          return
        }
        socketRef.current = socket
        socket.onopen = () => {
          try {
            socket.send(JSON.stringify({ cmd: 'start' }))
            setRecording(true)
            setBusy(false)
          } catch {
            finish()
          }
        }
        socket.onerror = () => {
          notify(actions, 'error', 'сервис распознавания не отвечает (запущен ли плагин?)')
          finish()
        }
        socket.onclose = () => {
          const unexpected = !closingRef.current && socketRef.current !== null
          socketRef.current = null
          setRecording(false)
          setBusy(false)
          if (unexpected) {
            notify(actions, 'error', 'связь с сервисом распознавания прервалась')
          }
        }
        socket.onmessage = event => {
          lastMsgRef.current = Date.now()
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          if (submittedRef.current && message.type !== 'final') return
          if (message.type === 'reset-done') {
            awaitingResetRef.current = false
            return
          }
          if (message.type === 'warming') {
            setPhase('warming')
          } else if (message.type === 'started') {
            setPhase('live')
          } else if (message.type === 'partial') {
            if (awaitingResetRef.current) return
            writeText(message.text || '')
          } else if (message.type === 'final') {
            if (!submittedRef.current) {
              const finalText = message.text || textRef.current
              if (finalText !== textRef.current) writeText(finalText)
            }
            const shouldSubmit = submitAfterStopRef.current
            submitAfterStopRef.current = false
            finish()
            if (shouldSubmit && !submittedRef.current && actions && actions.submit) {
              // экспресс-режим: текст уже в поле — отправляем без второго нажатия
              try {
                actions.submit()
              } catch (error) {
                notify(actions, 'error', 'не удалось отправить: ' + error)
              }
            }
          } else if (message.type === 'notice') {
            notify(actions, 'info', message.text || '')
          } else if (message.type === 'error') {
            notify(actions, 'error', message.text || 'ошибка распознавания')
          }
        }
      }

      const stop = () => {
        stopIntentRef.current = true
        const socket = socketRef.current
        try {
          if (socket) socket.send(JSON.stringify({ cmd: 'stop' }))
        } catch {
          finish()
        }
      }
      stopRef.current = stop
      startRef.current = start
      dictOpenRef.current = dictOpen
      recordingRef.current = recording
      draftRef.current = typeof draft === 'string' ? draft : ''

      // Сообщение отправлено (кнопкой в композере или Enter) — прекращаем слушать,
      // чтобы остаток распознавания не дописался в следующее сообщение.
      // Ручная правка и удаление текста диктовку НЕ останавливают.
      React.useEffect(() => {
        if (!recording || stopIntentRef.current) return
        if (inputPhase !== 'sending' && inputPhase !== 'submitting') return
        stopIntentRef.current = true
        submittedRef.current = true
        const socket = socketRef.current
        try {
          if (socket) socket.send(JSON.stringify({ cmd: 'cancel' }))
        } catch {
          finish()
        }
      }, [inputPhase, recording])

      // Enter во время записи — стоп без мыши. Повторный Enter отправит сообщение штатно.
      React.useEffect(() => {
        if (!recording) return undefined
        const onKeyDown = event => {
          if (event.key !== 'Enter') return
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
          event.preventDefault()
          event.stopPropagation()
          submitAfterStopRef.current = true      // экспресс: отправить сразу после остановки
          if (stopRef.current) stopRef.current()
          notify(actions, 'info', 'отправляю сообщение — диктовка остановлена')
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [recording, actions])

      // Space — диктовка без мыши. Останавливает всегда; запускает без модификатора
      // только на пустом поле и не из текстового input, чтобы пробел в тексте остался пробелом.
      React.useEffect(() => {
        const onKeyDown = event => {
          const isSpace = event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar'
          if (!isSpace) return
          if (dictOpenRef.current) return
          const box = boxRef.current
          if (box && box.contains(event.target)) return    // кнопка сама обработает нажатие
          const target = event.target
          if (target && target.closest && target.closest('button, a, [role="button"]')) return
          const active = document.activeElement
          const inTextInput = Boolean(active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'))
          if (recordingRef.current) {
            if (event.shiftKey) return                      // Shift+Space не трогаем
            event.preventDefault()
            event.stopPropagation()
            if (stopRef.current) stopRef.current()
            notify(actions, 'info', 'диктовка остановлена — проверьте текст и нажмите Enter для отправки')
            return
          }
          const drafting = String(draftRef.current || '')
          if (event.ctrlKey || event.altKey) {
            event.preventDefault()
            event.stopPropagation()
            if (startRef.current) startRef.current()
            return
          }
          if (inTextInput) return                           // в чужих полях ввода пробел не отбираем

          if (drafting.trim() !== '') {
            // В поле есть текст (остановились и правим): обычный пробел печатается как есть,
            // а быстрый двойной пробел запускает диктовку заново — без мышки.
            const now = Date.now()
            if (now - lastSpaceAtRef.current < 350) {
              lastSpaceAtRef.current = 0
              event.preventDefault()
              event.stopPropagation()
              if (startRef.current) startRef.current()
              notify(actions, 'info', 'диктовка запущена двойным пробелом')
              return
            }
            lastSpaceAtRef.current = now
            return
          }

          event.preventDefault()
          event.stopPropagation()
          if (startRef.current) startRef.current()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [actions])

      // Escape — стереть надиктованное и начать заново, без выделения и Backspace
      React.useEffect(() => {
        const onKeyDown = event => {
          if (event.key !== 'Escape') return
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
          if (dictOpenRef.current) return          // открыт диалог словаря — он закроется сам
          const tgt = event.target
          if (tgt && tgt.closest && tgt.closest('[data-tv-translator]')) return  // окно переводчика
          const currentDraft = String(draftRef.current || '')
          if (recordingRef.current) {
            // На ходу: чистим поле и просим сервис начать распознавание с нуля.
            // Запись при этом НЕ останавливается.
            event.preventDefault()
            event.stopPropagation()
            const socket = socketRef.current
            awaitingResetRef.current = true
            try {
              if (socket) socket.send(JSON.stringify({ cmd: 'reset' }))
            } catch {
              awaitingResetRef.current = false
            }
            if (actions && actions.setDraft) actions.setDraft('')
            textRef.current = ''
            baseRef.current = ''
            dictationRef.current = false
            notify(actions, 'info', 'поле очищено — диктуйте заново')
            return
          }
          // чистим любой текст в поле ввода, не только надиктованный
          if (!currentDraft.trim()) {
            dictationRef.current = false
            return
          }
          event.preventDefault()
          event.stopPropagation()
          if (actions && actions.setDraft) actions.setDraft('')
          textRef.current = ''
          baseRef.current = ''
          dictationRef.current = false
          notify(actions, 'info', 'поле очищено')
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [actions])

      const warmRef = React.useRef(0)

      const warmOnHover = () => {
        if (recording || busy) return
        const now = Date.now()
        if (now - warmRef.current < 60000) return     // не чаще раза в минуту
        warmRef.current = now
        fetch('http://127.0.0.1:' + PORT + '/warm', { method: 'POST' }).catch(() => {})
      }

      const onClick = () => {
        if (recording) stop()
        else start()
      }

      const openDictionary = event => {
        event.preventDefault()
        event.stopPropagation()
        const remembered = lastSelectionRef.current
        const recent = remembered.text && Date.now() - remembered.at < 120000
        const picked = (selectedText() || (recent ? remembered.text : '')).trim()
        if (!picked) {
          notify(actions, 'info', 'выделите в поле ввода или в сообщении слово, которое модель поняла неверно')
          return
        }
        setDictWrong(picked)
        setDictRight('')
        setDictOpen(true)
      }

      openRef.current = openDictionary

      const closeDictionary = () => {
        setDictOpen(false)
        setDictBusy(false)
      }

      const saveDictionary = async () => {
        const wrong = dictWrong.trim()
        const right = dictRight.trim()
        if (!wrong || !right) {
          notify(actions, 'error', 'заполните правильное слово')
          return
        }
        setDictBusy(true)
        try {
          const response = await fetch('http://127.0.0.1:' + PORT + '/dictionary', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: right, variants: [wrong] }),
          })
          const data = await response.json()
          if (data && data.ok) {
            notify(actions, 'info', 'в словарь добавлено: ' + data.line)
            closeDictionary()
          } else {
            notify(actions, 'error', (data && data.error) || 'не удалось добавить слово')
            setDictBusy(false)
          }
        } catch (error) {
          notify(actions, 'error', 'сервис словаря недоступен')
          setDictBusy(false)
        }
      }

      const warming = phase === 'warming'
      const live = phase === 'live'
      const accent = warming ? '#e0524f' : live ? '#2e8b75' : '#767676'
      const title = warming
        ? 'Модель прогревается — подождите, кнопка станет зелёной'
        : live
          ? 'Можно говорить: модель готова. Нажмите, чтобы остановить'
          : 'Голосовой ввод. Правый клик по кнопке при выделенном слове — добавить в словарь'

      const button = h(
        'button',
        {
          type: 'button',
          title,
          'aria-label': title,
          'aria-pressed': recording,
          onClick,
          onPointerEnter: warmOnHover,
          disabled: busy,
          style: {
            width: 28,
            height: 28,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 0,
            border: '1px solid ' + (warming ? '#e0524f' : live ? '#2e8b75' : 'transparent'),
            borderRadius: 8,
            background: warming ? 'rgba(224,82,79,.14)'
              : live ? 'rgba(46,139,117,.16)' : 'transparent',
            color: accent,
            cursor: busy ? 'progress' : 'pointer',
            opacity: busy ? 0.5 : 1,
            animation: warming ? 'tvPulse .9s ease-in-out infinite' : 'none',
            transition: 'background .15s, border-color .15s, color .15s',
          },
        },
        h(MicIcon, { color: accent }),
      )

      const timer = recording
        ? h('span', {
          key: 'timer',
          'aria-live': 'off',
          style: {
            font: '11px/1 "Cascadia Mono", Consolas, monospace',
            fontVariantNumeric: 'tabular-nums',
            color: accent,
            padding: '0 2px',
            userSelect: 'none',
          },
        }, clock(elapsed))
        : null

      const dialog = dictOpen
        ? h('div', {
          role: 'dialog',
          'aria-label': 'Добавить слово в словарь',
          style: {
            position: 'fixed',
            right: 16,
            bottom: 72,
            zIndex: 60,
            width: 300,
            padding: 12,
            borderRadius: 10,
            border: '1px solid #dcdcd8',
            background: '#ffffff',
            color: '#1c1c1c',
            boxShadow: '0 8px 24px rgba(0,0,0,.18)',
            font: '12px "Segoe UI", system-ui, sans-serif',
          },
        },
        h('div', { style: { fontWeight: 600, marginBottom: 8 } }, 'Добавить в словарь'),
        h('div', { style: { color: '#5c5c5c', marginBottom: 4 } },
          'Модель поняла: ', h('b', null, dictWrong)),
        h('input', {
          value: dictRight,
          autoFocus: true,
          placeholder: 'как писать правильно',
          onChange: event => setDictRight(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter') saveDictionary()
            if (event.key === 'Escape') closeDictionary()
          },
          style: {
            width: '100%',
            boxSizing: 'border-box',
            height: 30,
            marginBottom: 10,
            padding: '0 8px',
            borderRadius: 8,
            border: '1px solid #dcdcd8',
            background: '#fafafa',
            color: '#1c1c1c',
            font: '12px "Segoe UI", system-ui, sans-serif',
          },
        }),
        h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            onClick: closeDictionary,
            disabled: dictBusy,
            style: {
              height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #dcdcd8',
              background: '#f4f4f2', color: '#1c1c1c', cursor: 'pointer',
            },
          }, 'Отмена'),
          h('button', {
            type: 'button',
            onClick: saveDictionary,
            disabled: dictBusy,
            style: {
              height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #2e8b75',
              background: '#2e8b75', color: '#ffffff', cursor: 'pointer',
            },
          }, dictBusy ? 'Сохраняю…' : 'Добавить')),
        )
        : null

      const colorMap = micColors(mics)
      const selectedMic = mics.find(item => String(item.index) === String(micId))
      const selectedIsSystem = Boolean(selectedMic && selectedMic.source === 'system')
      const selectedColor = colorMap.get(String(micId)) || MIC_NEUTRAL
      const windowsDefault = mics.find(item => item.default && item.source !== 'system')
      const norm = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
      // Windows назначила другой микрофон, чем выбран у нас — это надо видеть сразу
      const switched = Boolean(!selectedIsSystem && windowsDefault && String(windowsDefault.index) !== String(micId))
      // Сохранённый микрофон недоступен, работает запасной — тоже предупреждаем
      const fallback = Boolean(micInfo.storedName && micInfo.currentName &&
        norm(micInfo.storedName) !== norm(micInfo.currentName))
      const warn = switched || fallback
      const selectTitle = selectedIsSystem
        ? 'Системный звук Windows (WASAPI loopback): ' + selectedMic.name +
          '. Захватывается вывод, микрофон не используется.'
        : fallback
        ? 'Сохранённый микрофон «' + micInfo.storedName + '» сейчас недоступен, используется «' +
          micInfo.currentName + '». Выберите нужный в списке.'
        : switched
          ? 'Windows переключила микрофон на: ' + windowsDefault.name + '. Сейчас используется: ' +
            (selectedMic ? selectedMic.name : 'не выбран')
          : 'Микрофон TalkerBox STT (цвет и метка — какое устройство выбрано)'
            + (windowsDefault ? '. По умолчанию в Windows: ' + micLabel(windowsDefault.name) : '')
      const widestLabel = mics.reduce((longest, item) =>
        Math.max(longest, micLabel(item.name).length), 0)
      // метка-эмодзи + левый отступ + место под свою стрелку
      const selectWidth = Math.min(280, Math.max(84, Math.round(widestLabel * 6.1) + 40))
      const selectedLabel = selectedMic ? micLabel(selectedMic.name) : 'Источник не выбран'
      const toggleMicMenu = () => {
        if (recording) return
        if (micOpen) {
          setMicOpen(false)
          return
        }
        const rect = micButtonRef.current ? micButtonRef.current.getBoundingClientRect() : null
        const menuHeight = Math.min(320, Math.max(1, mics.length) * 32 + 10)
        const openAbove = Boolean(rect && window.innerHeight - rect.bottom - 2 < menuHeight)
        const menuWidth = Math.max(rect ? rect.width : selectWidth, 180)
        setMicMenuPos({
          left: rect
            ? Math.min(Math.max(4, rect.left), Math.max(4, window.innerWidth - menuWidth - 4))
            : 0,
          top: rect
            ? (openAbove ? Math.max(4, rect.top - menuHeight - 2) : rect.bottom + 2)
            : 0,
          width: rect ? rect.width : selectWidth,
        })
        setMicOpen(true)
        refreshMics()
      }

      const micMenu = micOpen
        ? h('div', {
            ref: micMenuRef,
            style: {
              position: createPortal ? 'fixed' : 'absolute',
              left: createPortal ? micMenuPos.left : 0,
              top: createPortal ? micMenuPos.top : '100%',
              minWidth: Math.max(micMenuPos.width || 0, selectWidth, 180),
              maxWidth: 340, padding: 4, borderRadius: 8,
              border: '1px solid #cfd7e3', background: '#ffffff',
              boxShadow: '0 8px 24px rgba(0,0,0,.18)', zIndex: 100000,
              maxHeight: 'min(320px, 70vh)', overflowY: 'auto',
            },
          }, mics.map(item => {
            const color = colorMap.get(String(item.index)) || MIC_NEUTRAL
            return h('button', {
              key: item.index,
              type: 'button',
              onClick: () => chooseMic(String(item.index)),
              style: {
                display: 'flex', alignItems: 'center', gap: 6, width: '100%',
                padding: '6px 8px', border: 'none', borderRadius: 6,
                background: color.bg, color: color.fg,
                font: '600 11px "Segoe UI", system-ui, sans-serif',
                cursor: 'pointer', textAlign: 'left',
                boxShadow: String(item.index) === String(micId)
                  ? 'inset 0 0 0 1px ' + color.border : 'none',
              },
            },
              item.source === 'system'
                ? h(WindowsSoundIcon, { size: 15 })
                : h('span', { style: { fontSize: 12, lineHeight: 1 } }, color.mark),
              h('span', { style: { whiteSpace: 'nowrap' } }, micLabel(item.name)))
          }))
        : null
      const micMenuNode = micMenu
        ? (createPortal ? createPortal(micMenu, document.body) : micMenu)
        : null
      const micSelect = mics.length > 1
        ? h('span', {
            style: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
          },
          h('button', {
            ref: micButtonRef,
            type: 'button',
            title: selectTitle,
            onClick: toggleMicMenu,
            disabled: recording,
            style: {
              height: 24, width: selectWidth, display: 'flex', alignItems: 'center', gap: 4,
              padding: '0 8px 0 5px', border: warn ? '2px solid #e0a100' : '1px solid ' + selectedColor.border,
              borderRadius: 6, background: selectedColor.bg, color: selectedColor.fg,
              fontSize: 11, fontWeight: 600, fontFamily: 'inherit',
              cursor: recording ? 'default' : 'pointer', boxSizing: 'border-box', textAlign: 'left',
            },
          },
            selectedIsSystem
              ? h(WindowsSoundIcon, { size: 16 })
              : h('span', { style: { fontSize: 12, lineHeight: 1 } }, selectedColor.mark),
            h('span', {
              style: {
                flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            }, selectedLabel),
            h('span', {
              'aria-hidden': true,
              style: { width: 8, flex: '0 0 auto', textAlign: 'center', fontSize: 8, opacity: 0.7 },
            }, '▾')))
        : null

      const pulseStyle = h('style', { key: 'tv-pulse' },
        '@keyframes tvPulse{0%,100%{opacity:1;transform:scale(1)}'
        + '50%{opacity:.5;transform:scale(.9)}}')

      return h('span', {
        ref: boxRef,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4,
                 marginLeft: -1, marginRight: -1, position: 'relative' },
        onPointerEnter: refreshMics,
      }, pulseStyle, micSelect, micMenuNode, timer, button, dialog)
    }


    // Свой курсор для перетаскивания: тёмные стрелки с белой обводкой,
    // потому что системный grab в этой теме белый и сливается с фоном.
    const DRAG_CURSOR = [
      "<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20' viewBox='0 0 20 20'>",
      "<g fill='none' stroke='%23ffffff' stroke-width='3.6' stroke-linecap='round' stroke-linejoin='round'>",
      "<path d='M10 2v16M2 10h16'/>",
      "<path d='M10 2l-3 3M10 2l3 3M10 18l-3-3M10 18l3-3M2 10l3-3M2 10l3 3M18 10l-3-3M18 10l-3 3'/>",
      "</g>",
      "<g fill='none' stroke='%2316324F' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'>",
      "<path d='M10 2v16M2 10h16'/>",
      "<path d='M10 2l-3 3M10 2l3 3M10 18l-3-3M10 18l3-3M2 10l3-3M2 10l3 3M18 10l-3-3M18 10l-3 3'/>",
      "</g></svg>",
    ].join('')

    function CassetteIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 19, height: 19, 'aria-hidden': true,
          style: { display: 'block', pointerEvents: 'none' } },
        h('rect', { x: 1.3, y: 2.6, width: 13.4, height: 10.8, rx: 2,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.0 }),
        h('path', { d: 'M4.7 2.7 L6.0 4.6 L10.0 4.6 L11.3 2.7',
          fill: 'none', stroke: 'currentColor', strokeWidth: 0.85, strokeLinejoin: 'round' }),
        h('circle', { cx: 5.6, cy: 9.3, r: 1.85, fill: 'none', stroke: 'currentColor', strokeWidth: 0.95 }),
        h('circle', { cx: 10.4, cy: 9.3, r: 1.85, fill: 'none', stroke: 'currentColor', strokeWidth: 0.95 }),
        h('path', { d: 'M7.45 9.3 L8.55 9.3', stroke: 'currentColor', strokeWidth: 0.85, strokeLinecap: 'round' })
      )
    }

    function TimeField(props) {
      const parts = String(props.value || '00:00:00').split(':')
      const initial = parts.length === 3 ? parts : ['00', '00', '00']
      const [draft, setDraft] = React.useState(initial)
      const refs = [React.useRef(null), React.useRef(null), React.useRef(null)]

      const emit = next => {
        const text = next.map(item => {
          const digits = String(item || '').replace(/\D/g, '').slice(0, 2)
          return digits ? digits.padStart(2, '0') : '00'
        }).join(':')
        props.onChange(text)
      }

      const change = (index, raw) => {
        const digits = String(raw).replace(/\D/g, '').slice(0, 2)
        const next = [...draft]
        next[index] = digits
        setDraft(next)
        emit(next)
      }

      const pad = index => {
        const next = [...draft]
        const digits = String(next[index] || '').replace(/\D/g, '').slice(0, 2)
        next[index] = digits ? digits.padStart(2, '0') : '00'
        setDraft(next)
        emit(next)
      }

      const step = (index, delta) => {
        const current = parseInt(draft[index] || '0', 10) || 0
        const next = [...draft]
        next[index] = String((current + delta + 60) % 60).padStart(2, '0')
        setDraft(next)
        emit(next)
      }

      const styleFor = index => ({
        width: 26, height: 24, boxSizing: 'border-box', borderRadius: 5,
        border: '1px solid #dcdcd8', background: '#fff', padding: 0,
        textAlign: 'center', fontSize: 12, fontFamily: 'Consolas, monospace',
        color: (draft[index] || '00') === '00' ? '#8b93a1' : '#1f2430',
      })

      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 2 } },
        [0, 1, 2].map(index => h('span', { key: index, style: { display: 'inline-flex', alignItems: 'center' } },
          h('input', {
            ref: refs[index],
            value: draft[index] || '',
            inputMode: 'numeric',
            autoComplete: 'off',
            placeholder: '00',
            style: styleFor(index),
            onChange: event => change(index, event.target.value),
            onFocus: () => {
              const next = [...draft]
              next[index] = ''
              setDraft(next)
            },
            onClick: event => event.target.select(),
            onBlur: () => pad(index),
            onKeyDown: event => {
              if (event.key === 'ArrowUp') { event.preventDefault(); step(index, 1) }
              if (event.key === 'ArrowDown') { event.preventDefault(); step(index, -1) }
              if (event.key === 'Backspace' && !draft[index] && index > 0 && refs[index - 1].current) {
                refs[index - 1].current.focus()
              }
            },
          }),
          index < 2 ? h('span', { style: { color: '#8b93a1', margin: '0 1px' } }, ':') : null)))
    }

    // Панель живёт в модуле: переключение чатов пересоздаёт компонент, но задача
    // на сервере продолжается — состояние и опрос должны это пережить.
    const BG = { open: false, job: null, id: '', lastId: '', timer: null, busy: false,
                 origin: '', sent: '', listeners: new Set(),
                 ui: { speakers: '0', names: '', title: '', tab: 'file', link: '',
                       rangeFrom: '00:00:00', rangeTo: '00:00:00' } }
    const bgEmit = () => { BG.listeners.forEach(fn => { try { fn(BG.job) } catch (error) { /* пусто */ } }) }
    const bgStop = () => {
      if (BG.timer) clearInterval(BG.timer)
      BG.timer = null
      BG.busy = false
    }
    const bgFetch = () => {
      if (!BG.id) return
      fetch('http://127.0.0.1:' + PORT + '/transcribe/status?id=' + BG.id)
        .then(response => response.json())
        .then(data => {
          BG.job = data || null
          const terminal = data && (data.state === 'done' || data.state === 'error' || data.state === 'cancelled')
          if (!data || !data.state || terminal) bgStop()
          bgEmit()
        })
        .catch(() => { /* сервис занят — следующий тик */ })
    }
    const bgStart = id => {
      if (BG.timer) clearInterval(BG.timer)
      BG.id = id
      BG.busy = true
      BG.timer = setInterval(bgFetch, 800)
      bgFetch()
    }

    function TranscribeButton(props) {
      const actions = props.inputActions
      const sessionId = props && props.sessionId
      const [open, setOpen] = React.useState(BG.open)
      const [speakers, setSpeakers] = React.useState(BG.ui.speakers)
      const [names, setNames] = React.useState(BG.ui.names)
      const [file, setFile] = React.useState(null)
      const [title, setTitle] = React.useState(BG.ui.title)
      const [tab, setTab] = React.useState(BG.ui.tab)
      const [notes, setNotes] = React.useState(() => {
        try {
          return window.localStorage.getItem('talker.notepad') || ''
        } catch {
          return ''
        }
      })
      const [link, setLink] = React.useState(BG.ui.link)
      const [rangeFrom, setRangeFrom] = React.useState(BG.ui.rangeFrom)
      const [rangeTo, setRangeTo] = React.useState(BG.ui.rangeTo)
      const [soundOn, setSoundOn] = React.useState(() => {
        try {
          const stored = window.localStorage.getItem('talker.transcribe.sound')
          return stored === null ? true : stored === '1'
        } catch {
          return true
        }
      })
      const soundRef = React.useRef(true)
      const inOrigin = !BG.origin || BG.origin === (props && props.sessionId)
      const [job, setJob] = React.useState(inOrigin ? BG.job : null)
      const [busy, setBusy] = React.useState(inOrigin ? BG.busy : false)
      const [dragging, setDragging] = React.useState(false)
      const inputRef = React.useRef(null)
      const pollRef = React.useRef(null)
      const [pos, setPos] = React.useState(null)   // null = угол по умолчанию
      const [now, setNow] = React.useState(Date.now())
      const [finalElapsed, setFinalElapsed] = React.useState(0)
      const startedRef = React.useRef(Date.now())
      const [sendToChat, setSendToChat] = React.useState(true)
      const [trial, setTrial] = React.useState(null)
      const [polish, setPolish] = React.useState(() => {
        try {
          const stored = window.localStorage.getItem('talker.transcribe.polish')
          return stored === null ? true : stored === '1'
        } catch {
          return true
        }
      })
      const sentRef = React.useRef('')             // id задачи, уже отправленной в чат
      const dragRef = React.useRef(null)

      // перетаскивание панели за заголовок
      const startDrag = event => {
        // Панель ищем вверх по дереву по метке: если обработчик когда-нибудь
        // снова повесят на саму панель, parentElement окажется body и окно
        // прыгнет в левый верхний угол.
        const node = event.currentTarget
        const panel = (node.closest && node.closest('[data-talker-panel]')) || node.parentElement
        if (!panel) return
        const rect = panel.getBoundingClientRect()
        dragRef.current = {
          dx: event.clientX - rect.left,
          dy: event.clientY - rect.top,
          maxX: Math.max(8, window.innerWidth - rect.width - 8),
          maxY: Math.max(8, window.innerHeight - 118 - rect.height - 8),
        }
        setPos({ x: Math.max(8, rect.left), y: Math.max(8, rect.top) })
        document.body.style.userSelect = 'none'
        event.preventDefault()
        event.stopPropagation()
      }

      React.useEffect(() => {
        if (!busy) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [busy])

      React.useEffect(() => {
        const id = 'talker-tb-styles'
        if (document.getElementById(id)) return undefined
        const style = document.createElement('style')
        style.id = id
        style.textContent = [
          '.talker-tb-btn { transition: background .15s, border-color .15s, box-shadow .15s, transform .06s; }',
          '.talker-tb-btn:hover:not(:disabled) { background: #3aa389 !important; border-color: #3aa389 !important; box-shadow: 0 2px 8px rgba(46,139,117,.28); }',
          '.talker-tb-btn:active:not(:disabled) { transform: translateY(1px) scale(.98); box-shadow: none; }',
          '#root [class*="standardControls"] { gap: 5px !important; column-gap: 5px !important; }',
          '.talker-drag { cursor: url("data:image/svg+xml;utf8,' + DRAG_CURSOR + '") 10 10, grab; }',
          '.talker-drag:active { cursor: grabbing; }',
        ].join('\n')
        document.head.appendChild(style)
        return undefined
      }, [])

      React.useEffect(() => {
        const move = event => {
          const drag = dragRef.current
          if (!drag) return
          setPos({
            x: Math.max(8, Math.min(drag.maxX, event.clientX - drag.dx)),
            y: Math.max(8, Math.min(drag.maxY, event.clientY - drag.dy)),
          })
        }
        const up = () => {
          dragRef.current = null
          document.body.style.userSelect = ''
        }
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
        return () => {
          window.removeEventListener('mousemove', move)
          window.removeEventListener('mouseup', up)
        }
      }, [])

      React.useEffect(() => { BG.open = open }, [open])

      React.useEffect(() => {
        if (!open) return
        let alive = true
        fetch('http://127.0.0.1:' + PORT + '/trial')
          .then(response => response.json())
          .then(data => { if (alive) setTrial(data) })
          .catch(() => {})
        return () => { alive = false }
      }, [open])

      React.useEffect(() => {
        Object.assign(BG.ui, { speakers, names, title, tab, link, rangeFrom, rangeTo })
      }, [speakers, names, title, tab, link, rangeFrom, rangeTo])

      React.useEffect(() => {
        const listener = data => {
          const mine = !BG.origin || BG.origin === sessionId
          if (!mine) {
            setJob(null)
            setBusy(false)
            return
          }
          setJob(data)
          setBusy(BG.busy)
          if (!data) return
          if (!data.state && data.error) {
            notify(actions, 'error', 'расшифровка: ' + data.error)
            return
          }
          const terminal = data.state === 'done' || data.state === 'error' || data.state === 'cancelled'
          if (!terminal) return
          const startMs = data.created ? data.created * 1000 : startedRef.current
          setFinalElapsed(Math.max(0, Math.floor((Date.now() - startMs) / 1000)))
          if (data.state === 'done') {
            if (soundRef.current) playDone()
            if (sendToChatRef.current && BG.sent !== BG.lastId) {
              BG.sent = BG.lastId
              sendTranscriptToChat(data)
            }
            notify(actions, 'info', 'расшифровка готова')
          }
          if (data.state === 'error') notify(actions, 'error', 'расшифровка: ' + (data.error || 'ошибка'))
        }
        BG.listeners.add(listener)
        if (BG.job) listener(BG.job)
        return () => { BG.listeners.delete(listener) }
      }, [])

      const poll = id => {
        BG.sent = ''
        BG.origin = sessionId || ''
        BG.lastId = id
        setJob(null)
        setBusy(true)
        bgStart(id)
      }

      const sendToChatRef = React.useRef(true)
      sendToChatRef.current = sendToChat
      soundRef.current = soundOn

      const playDone = () => {
        try {
          const audio = new Audio('http://127.0.0.1:' + PORT + '/sound/done.wav')
          audio.volume = 0.85
          audio.play().catch(() => {})
        } catch {
          // звук не критичен
        }
      }
      const polishRef = React.useRef(true)
      polishRef.current = polish

      // Сообщение агенту — единственное, что он видит гарантированно. Все пути
      // приходят из результата задачи сервиса, ничего не хардкодим.
      // ---- agent message (начало) ----
      const AGENT_DEFAULT_FORMAT = 'docx'
      const fmtClock = seconds => {
        const total = Math.max(0, Math.round(Number(seconds) || 0))
        return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0')
      }

      const buildTranscriptMessage = (result, source, options) => {
        const opts = options || {}
        const gaps = Array.isArray(result.gaps) ? result.gaps : []
        const labels = Number(result.labels || 0)
        const rows = []
        rows.push('Задача: расшифровка готова — собери из неё финальный документ.')
        rows.push('')
        if (source) rows.push('Источник: ' + source)
        rows.push('Текст: ' + (result.saved || '(файл не сохранён, текст ниже)'))
        if (result.saved_json) rows.push('Сегменты (точные секунды): ' + result.saved_json)
        rows.push(result.saved_timed
          ? 'Тайм-коды: ' + result.saved_timed
          : 'Тайм-коды: внутри текста, формат [м:сс] перед каждой репликой')
        rows.push(result.media
          ? 'Звук: ' + result.media + ' (копия плагина, удаляется через ' +
            Number(result.media_ttl_min || 5) + ' мин после готовности)'
          : 'Звук: плагин его не хранит — исходник остался у пользователя, ' +
            'MP3 сохраняется вручную кнопкой «Сохранить звук в MP3»')
        rows.push('Режим: ' + (opts.polish
          ? 'вычитка распознавания + правка по правилам редактуры'
          : 'вычитка распознавания; стилистическую правку не делать'))
        if (result.doc_name) {
          rows.push('Документ: ' + (result.desktop ? result.desktop + '\\' : '') + result.doc_name +
            ' — сохрани под этим именем, папку не меняй')
        }
        rows.push('Формат: ' + (opts.format || AGENT_DEFAULT_FORMAT) +
          ' (pdf или html — только если пользователь попросил)')
        if (result.instructions) {
          rows.push('')
          rows.push('Инструкция: ' + result.instructions + ' — прочитай этот файл до начала работы.')
        }
        const timings = result.timings || {}
        const timingParts = []
        if (timings.diarize) timingParts.push('диаризация ' + timings.diarize + ' с')
        if (timings.asr) timingParts.push('распознавание ' + timings.asr + ' с')
        if (timings.recovery) timingParts.push('довычитка ' + timings.recovery + ' с')
        if (timingParts.length) rows.push('Время по этапам: ' + timingParts.join(' · '))
        if (Number(result.recovered_count) > 0) {
          rows.push('Довычитка: восстановлено ' + fmtClock(result.recovered_seconds) +
            ' записи, реплик ' + result.recovered_count + ' — в тексте помечены «(восст.)», ' +
            'спикер унаследован от ближайшей реплики')
        }
        if (result.rules && opts.polish) rows.push('Правила редактуры: ' + result.rules)
        if (result.asr_rules) rows.push('Правила вычитки: ' + result.asr_rules)
        const covered = Number(result.duration) > 0
          ? Math.min(100, Math.round(100 * Number(result.speech || 0) / Number(result.duration)))
          : 0
        const shown = gaps.slice(0, 6).map(gap => gap.span).join(', ')
        const before = Number(result.coverage_before || 0)
        rows.push('Сводка: ' + fmtClock(result.duration) + ' записи, в репликах ' +
          fmtClock(result.speech) + ' (' + covered + '%' +
          (before && before < covered ? ', до довычитки ' + before + '%' : '') + ')' +
          ', пропусков > 15 с: ' + gaps.length +
          (gaps.length ? ' (' + shown + (gaps.length > 6 ? ' и ещё ' + (gaps.length - 6) : '') + ')' : '') +
          ', меток спикера: ' + labels + ' — это число меток движка, а не людей')
        rows.push('')
        rows.push('Начало текста:')
        return rows.join('\n')
      }
      // ---- agent message (конец) ----

      const sendTranscriptToChat = data => {
        if (!actions) return
        const result = data.result || {}
        const body = result.text || ''
        if (!body) return
        const limit = 12000
        const cut = body.length > limit
        const preview = body.length > 600 ? body.slice(0, 600) + '\n… (дальше в файле)' : body
        const header = buildTranscriptMessage(result, data.file || result.input_name, {
          polish: polishRef.current,
        })
        const message = result.saved
          ? header + '\n' + preview
          : header + '\n' + body.slice(0, limit) + (cut ? '\n… (обрезано)' : '')
        try {
          actions.setDraft(message)
          if (actions.focus) actions.focus()
          setTimeout(() => {
            try {
              if (actions.submit) actions.submit()
            } catch (error) {
              notify(actions, 'error', 'не удалось отправить расшифровку: ' + error)
            }
          }, 60)
        } catch (error) {
          notify(actions, 'error', 'не удалось подготовить сообщение: ' + error)
        }
      }

      const startFile = async picked => {
        if (!picked || busy) return
        if (trial && trial.expired) {
          notify(actions, 'error', trial.message || 'пробный период истёк')
          return
        }
        setFile(picked)
        setBusy(true)
        setJob(null)
        setFinalElapsed(0)
        startedRef.current = Date.now()
        const query = new URLSearchParams({
          name: picked.name,
          speakers: speakers === 'auto' ? '-1' : speakers,
          names: names.trim(),
          title: (title.trim() || picked.name.replace(/\.[^.]+$/, '')).slice(0, 80),
        })
        try {
          const response = await fetch(
            'http://127.0.0.1:' + PORT + '/transcribe/upload?' + query.toString(),
            { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: picked })
          const data = await response.json()
          if (!data || !data.ok) throw new Error((data && data.error) || 'сервис не принял файл')
          poll(data.job)
        } catch (error) {
          setBusy(false)
          notify(actions, 'error', 'транскрибация: ' + error)
        }
      }

      const startLink = async () => {
        const url = link.trim()
        if (!url || busy) return
        if (trial && trial.expired) {
          notify(actions, 'error', trial.message || 'пробный период истёк')
          return
        }
        setBusy(true)
        setJob(null)
        setFinalElapsed(0)
        startedRef.current = Date.now()
        const query = new URLSearchParams({
          url,
          start: rangeFrom === '00:00:00' ? '' : rangeFrom,
          end: rangeTo === '00:00:00' ? '' : rangeTo,
          speakers: speakers === 'auto' ? '-1' : speakers,
          names: names.trim(),
          title: title.trim(),
        })
        try {
          const response = await fetch(
            'http://127.0.0.1:' + PORT + '/transcribe/link?' + query.toString(),
            { method: 'POST' })
          const data = await response.json()
          if (!data || !data.ok) throw new Error((data && data.error) || 'сервис не принял ссылку')
          poll(data.job)
        } catch (error) {
          setBusy(false)
          notify(actions, 'error', 'ссылка: ' + error)
        }
      }

      const cancel = () => {
        if (!job || !job.id) return
        fetch('http://127.0.0.1:' + PORT + '/transcribe/cancel?id=' + job.id, { method: 'POST' })
          .catch(() => {})
      }

      const copyText = () => {
        if (!job || !job.result) return
        try {
          navigator.clipboard.writeText(job.result.text || '')
          notify(actions, 'info', 'текст скопирован')
        } catch (error) {
          notify(actions, 'error', 'не удалось скопировать')
        }
      }

      const button = h('button', {
        type: 'button',
        title: 'Расшифровка аудио и видео (повторный клик закрывает панель)',
        'aria-label': 'Расшифровка аудио и видео',
        'aria-pressed': open,
        onClick: () => {
          const next = !open
          setOpen(next)
          if (next) setPos(null)
        },
        style: {
          width: 28, height: 28, display: 'inline-flex', alignItems: 'center',
          justifyContent: 'center', padding: 0, borderRadius: 8,
          border: '1px solid ' + (open ? '#2e8b75' : 'transparent'),
          background: open ? 'rgba(46,139,117,.16)' : 'transparent',
          color: open ? '#2e8b75' : '#767676', cursor: 'pointer',
          transition: 'background .15s, border-color .15s, color .15s',
        },
      }, h(CassetteIcon))

      if (!open) return button

      const formatDuration = seconds => {
        const total = Math.max(0, Math.floor(seconds))
        const hours = Math.floor(total / 3600)
        const minutes = Math.floor((total % 3600) / 60)
        const rest = String(total % 60).padStart(2, '0')
        return hours > 0 ? hours + ':' + String(minutes).padStart(2, '0') + ':' + rest
                         : minutes + ':' + rest
      }
      const startMs = job && job.created ? job.created * 1000 : startedRef.current
      const elapsed = Math.max(0, Math.floor(((busy ? now : Date.now()) - startMs) / 1000))
      const progress = job && typeof job.progress === 'number' ? job.progress : 0
      const stageRaw = job ? (job.stage || '') : (busy ? 'отправка файла…' : '')
      const stage = stageRaw ? stageRaw.charAt(0).toUpperCase() + stageRaw.slice(1) : ''
      const rows = job && job.result && job.result.segments ? job.result.segments : []

      const panel = h('div', {
        role: 'dialog',
        'data-talker-panel': '1',
        'aria-label': 'Расшифровка файла',
        style: {
          position: 'fixed',
          WebkitAppRegion: 'no-drag',
          ...(pos ? { left: pos.x, top: pos.y } : { right: 77, bottom: 118 }),
          zIndex: 65, width: 430,
          maxHeight: '70vh', overflow: 'auto', padding: 14, borderRadius: 12,
          border: '1px solid rgba(0,0,0,.12)', background: 'rgba(244,246,241,.98)',
          color: '#1f2430', boxShadow: '0 12px 32px rgba(0,0,0,.18)',
          font: '12px "Segoe UI", system-ui, sans-serif',
        },
        onDragOver: event => { event.preventDefault(); setDragging(true) },
        onDragLeave: () => setDragging(false),
        onDrop: event => {
          event.preventDefault()
          setDragging(false)
          const dropped = event.dataTransfer && event.dataTransfer.files
          if (dropped && dropped.length) startFile(dropped[0])
        },
      },
        h('div', {
          className: 'talker-drag',
          onMouseDown: startDrag,
          title: 'Перетащите, чтобы подвинуть окно',
          style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                   marginBottom: 10, cursor: 'grab', userSelect: 'none',
                   WebkitAppRegion: 'no-drag' },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 14 } },
            h('button', {
              type: 'button',
              onMouseDown: event => event.stopPropagation(),
              onClick: () => setTab('file'),
              style: { border: 0, background: 'transparent', padding: '0 0 3px', cursor: 'pointer',
                fontSize: 13, fontWeight: tab === 'file' ? 700 : 400,
                color: tab === 'file' ? '#1f5f50' : '#3b4250',
                borderBottom: '2px solid ' + (tab === 'file' ? '#2e8b75' : 'transparent') },
            }, 'Расшифровка файла'),
            h('button', {
              type: 'button',
              onMouseDown: event => event.stopPropagation(),
              onClick: () => setTab('link'),
              style: { border: 0, background: 'transparent', padding: '0 0 3px', cursor: 'pointer',
                fontSize: 13, fontWeight: tab === 'link' ? 700 : 400,
                color: tab === 'link' ? '#1f5f50' : '#3b4250',
                borderBottom: '2px solid ' + (tab === 'link' ? '#2e8b75' : 'transparent') },
            }, 'Распознавание из ссылки'),
            h('button', {
              type: 'button',
              onMouseDown: event => event.stopPropagation(),
              onClick: () => setTab('notes'),
              style: { border: 0, background: 'transparent', padding: '0 0 3px', cursor: 'pointer',
                fontSize: 13, fontWeight: tab === 'notes' ? 700 : 400,
                color: tab === 'notes' ? '#1f5f50' : '#3b4250',
                borderBottom: '2px solid ' + (tab === 'notes' ? '#2e8b75' : 'transparent') },
            }, 'Блокнот')),
          h('div', {
            className: 'talker-drag',
            title: 'Перетащите за этот угол, чтобы подвинуть окно',
            style: { flex: 1, alignSelf: 'stretch', minWidth: 24 },
          })),

        h('input', {
          ref: inputRef, type: 'file', accept: 'audio/*,video/*',
          style: { display: 'none' },
          onChange: event => {
            const picked = event.target.files && event.target.files[0]
            if (picked) {
              setTitle(picked.name.replace(/\.[^.]+$/, '').slice(0, 60))
              startFile(picked)
            }
            event.target.value = ''
          },
        }),

        tab === 'file'
          ? h('div', {
              onClick: () => inputRef.current && inputRef.current.click(),
              style: {
                border: '1px dashed ' + (dragging ? '#2e8b75' : '#cfd4dd'), borderRadius: 10,
                padding: '16px 12px', textAlign: 'center', cursor: 'pointer',
                background: dragging ? 'rgba(46,139,117,.08)' : '#fbfcfa', marginBottom: 10,
              },
            },
              h('div', { style: { fontWeight: 600, marginBottom: 4 } },
                file ? file.name : 'Перетащите аудио или видео'),
              h('div', { style: { color: '#6b7280', fontSize: 11 } },
                file ? Math.round(file.size / 1024 / 1024 * 10) / 10 + ' МБ · нажмите, чтобы выбрать другой'
                     : 'любой формат · или нажмите, чтобы выбрать файл'))
          : null,

        tab === 'link' ? h('div', null,
        h('div', { style: { fontSize: 11, color: '#6b7280', marginBottom: 4 } },
          'Ссылка на видео (YouTube, Rutube)'),
        h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
          h('input', {
            value: link,
            onChange: event => setLink(event.target.value),
            placeholder: 'https://…',
            style: { flex: 1, minWidth: 0, height: 26, boxSizing: 'border-box', borderRadius: 7,
              border: '1px solid #dcdcd8', background: '#fff', padding: '0 7px', fontSize: 12 },
          }),
          h('button', {
            type: 'button',
            className: 'talker-tb-btn',
            title: 'Распознать',
            'aria-label': 'Распознать',
            onClick: startLink,
            disabled: busy || !link.trim(),
            style: { width: 30, height: 26, display: 'inline-flex', alignItems: 'center',
              justifyContent: 'center', padding: 0, borderRadius: 7, border: '1px solid #2e8b75',
              background: busy || !link.trim() ? '#dfe4e0' : '#2e8b75',
              color: busy || !link.trim() ? '#8b93a1' : '#fff',
              cursor: busy || !link.trim() ? 'default' : 'pointer' },
          }, h('svg', { viewBox: '0 0 16 16', width: 11, height: 11, style: { display: 'block' } },
            h('path', { d: 'M4.5 2.8 L13 8 L4.5 13.2 Z', fill: 'currentColor' }))),
          h('button', {
            type: 'button',
            title: 'Остановить',
            'aria-label': 'Остановить',
            onClick: cancel,
            disabled: !busy,
            style: { width: 30, height: 26, display: 'inline-flex', alignItems: 'center',
              justifyContent: 'center', padding: 0, borderRadius: 7,
              border: '1px solid ' + (busy ? '#d05a4a' : '#dcdcd8'),
              background: busy ? '#d05a4a' : '#eef0ec',
              color: busy ? '#fff' : '#9aa3ad',
              cursor: busy ? 'pointer' : 'default' },
          }, h('svg', { viewBox: '0 0 16 16', width: 10, height: 10, style: { display: 'block' } },
            h('rect', { x: 3.5, y: 3.5, width: 9, height: 9, rx: 1.5, fill: 'currentColor' })))),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, flexWrap: 'nowrap' } },
          h('span', { style: { fontSize: 11, color: '#6b7280', whiteSpace: 'nowrap' } }, 'Распознать фрагмент с'),
          h(TimeField, { value: rangeFrom, onChange: setRangeFrom }),
          h('span', { style: { fontSize: 11, color: '#6b7280' } }, 'по'),
          h(TimeField, { value: rangeTo, onChange: setRangeTo })),

        h('div', { style: { fontSize: 10.5, color: '#5aa88f', lineHeight: 1.4, marginBottom: 10 } },
          'Вставьте ссылку и нажмите кнопку «Пуск». Поля времени — необязательный фрагмент. ' +
          'Если оставить 00:00:00, распознаётся весь ролик.')) : null,

        tab === 'notes'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              h('textarea', {
                value: notes,
                onChange: event => {
                  const value = event.target.value
                  setNotes(value)
                  try { window.localStorage.setItem('talker.notepad', value) } catch { /* не критично */ }
                },
                placeholder: 'Заметки, памятки, черновики…',
                style: { width: '100%', height: 250, resize: 'vertical', boxSizing: 'border-box',
                  border: '1px solid #dcdcd8', borderRadius: 8, padding: 8, background: '#fff',
                  fontSize: 12, lineHeight: 1.45, fontFamily: '"Segoe UI", system-ui, sans-serif',
                  color: '#1f2430', outline: 'none' },
              }),
              h('div', { style: { fontSize: 10.5, color: '#5aa88f' } },
                'Сохраняется автоматически на этом компьютере'))
          : h(React.Fragment, null,
        h('label', { style: { display: 'block', fontSize: 11, color: '#6b7280', marginBottom: 8 } },
          h('div', { style: { marginBottom: 3 } }, 'Название файла .txt после транскрибации'),
          h('input', {
            value: title,
            onChange: event => setTitle(event.target.value),
            placeholder: 'Например: Аудиокнига «Агентство Континентал»',
            style: { width: '100%', height: 26, boxSizing: 'border-box', borderRadius: 7,
              border: '1px solid #dcdcd8', background: '#fff', padding: '0 7px', fontSize: 12 },
          })),

        h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
          h('label', { style: { flex: '0 0 auto', fontSize: 11, color: '#6b7280' } },
            h('div', { style: { marginBottom: 3 } }, 'Спикеров'),
            h('select', {
              value: speakers,
              onChange: event => setSpeakers(event.target.value),
              style: { height: 26, borderRadius: 7, border: '1px solid #dcdcd8', background: '#fff', fontSize: 12 },
            },
              ['0', 'auto', '2', '3', '4', '5', '6'].map(value =>
                h('option', { key: value, value },
                  value === 'auto' ? 'Авто' : value === '0' ? 'Нет спикеров' : value)))),
          h('label', { style: { flex: 1, minWidth: 0, fontSize: 11, color: '#6b7280' } },
            h('div', { style: { marginBottom: 3 } }, 'Имена через запятую (необязательно)'),
            h('input', {
              value: names,
              onChange: event => setNames(event.target.value),
              placeholder: 'Иван, Пётр, Анна',
              style: { width: '100%', height: 26, boxSizing: 'border-box', borderRadius: 7,
                border: '1px solid #dcdcd8', background: '#fff', padding: '0 7px', fontSize: 12 },
            }))),

        h('label', {
          style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10,
                   fontSize: 11, color: '#4b5563', cursor: 'pointer' },
        },
          h('input', {
            type: 'checkbox',
            checked: sendToChat,
            style: { accentColor: '#2e8b75' },
            onChange: event => setSendToChat(event.target.checked),
          }),
          'Отправить в чат — агент оформит и сохранит в Word'),

        h('label', {
          style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10,
                   fontSize: 11, color: '#4b5563', cursor: 'pointer' },
        },
          h('input', {
            type: 'checkbox',
            checked: polish,
            style: { accentColor: '#2e8b75' },
            onChange: event => {
              const next = event.target.checked
              setPolish(next)
              try { window.localStorage.setItem('talker.transcribe.polish', next ? '1' : '0') } catch { /* не критично */ }
            },
          }),
          'Править по правилам русского языка'),

        h('div', {
          style: { marginTop: -6, marginBottom: 10, fontSize: 10.5, color: '#5aa88f', lineHeight: 1.4 },
        },
          'Включайте для блогов, интервью и живых разговоров: там встречаются перегруженные фразы. ' +
          'Для аудиокниг и начиток готового текста выключите — правка не нужна.'),

        h('label', {
          style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10,
                   fontSize: 11, color: '#4b5563', cursor: 'pointer' },
        },
          h('input', {
            type: 'checkbox',
            checked: soundOn,
            style: { accentColor: '#2e8b75' },
            onChange: event => {
              const next = event.target.checked
              setSoundOn(next)
              try { window.localStorage.setItem('talker.transcribe.sound', next ? '1' : '0') } catch { /* не критично */ }
              if (next) {
                try { new Audio('http://127.0.0.1:' + PORT + '/sound/done.wav').play().catch(() => {}) } catch { /* тихо */ }
              }
            },
          }),
          'Звуковое уведомление о завершении'),

        stage || busy
          ? h('div', { style: { marginBottom: 10 } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#4b5563', marginBottom: 4 } },
                h('span', null, (stage || 'Работаю…') + (busy ? '  ·  прошло ' + formatDuration(elapsed) : '')),
                h('span', null, progress + '%')),
              h('div', { style: { height: 6, borderRadius: 3, background: '#e6e9e4', overflow: 'hidden' } },
                h('div', { style: { width: progress + '%', height: '100%', background: '#2e8b75', transition: 'width .3s' } })),
              job && job.speakers
                ? h('div', { style: { fontSize: 11, color: '#6b7280', marginTop: 4 } },
                    'спикеров: ' + job.speakers + (job.segments_total ? ' · сегментов: ' + job.segments_total : ''))
                : null,
              busy ? h('button', {
                type: 'button', onClick: cancel,
                style: { marginTop: 6, height: 24, padding: '0 10px', borderRadius: 7, border: '1px solid #dcdcd8',
                  background: '#f4f4f2', cursor: 'pointer', fontSize: 11 },
              }, 'Остановить') : null)
          : null,

        job && job.result
          ? h('div', null,
              h('div', { style: { fontSize: 11.5, fontWeight: 600, color: '#c0392b', marginBottom: 6 } },
                'Длительность: ' + job.result.duration + ' с · Реплик: ' + rows.length +
                (finalElapsed ? ' · Обработано за ' + formatDuration(finalElapsed) : '')),
              job.result.saved
                ? h('div', { style: { fontSize: 10.5, color: '#8b93a1', marginBottom: 6, wordBreak: 'break-all' } },
                    'сохранено: ' + job.result.saved)
                : null,
              job.result.solo
                ? h('div', { style: { maxHeight: 190, overflow: 'auto', border: '1px solid #e6e9e4',
                    borderRadius: 8, padding: 8, background: '#fff', whiteSpace: 'pre-wrap', lineHeight: 1.45 } },
                    job.result.text)
                : h('div', { style: { maxHeight: 190, overflow: 'auto', border: '1px solid #e6e9e4', borderRadius: 8, padding: 8, background: '#fff' } },
                rows.slice(0, 60).map((row, index) =>
                  h('div', { key: index, style: { marginBottom: 5, lineHeight: 1.4 } },
                    h('span', { style: { color: '#2e8b75', fontWeight: 600, marginRight: 5 } },
                      '[' + Math.floor(row.start / 60) + ':' + String(Math.floor(row.start % 60)).padStart(2, '0') + ']'),
                    h('span', { style: { fontWeight: 600, marginRight: 5 } }, 'Спикер ' + (row.speaker + 1) + ':'),
                    h('span', null, row.text)))),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
                h('button', {
                  type: 'button', onClick: copyText,
                  style: { height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #dcdcd8',
                    background: '#f4f4f2', cursor: 'pointer', fontSize: 12 },
                }, 'Копировать'),
                h('button', {
                  type: 'button',
                  onClick: () => {
                    fetch('http://127.0.0.1:' + PORT + '/transcribe/reveal', {
                      method: 'POST', headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ path: (job.result && job.result.saved) || '' }),
                    }).catch(() => {})
                  },
                  style: { height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #dcdcd8',
                    background: '#f4f4f2', cursor: 'pointer', fontSize: 12 },
                }, 'Открыть папку'),
                ))
          : null
            ),
        h('div', { style: { marginTop: 10, display: 'flex', alignItems: 'center',
                            justifyContent: 'space-between', gap: 8 } },
          h('span', { style: { fontSize: 10.5, color: '#8b93a1' } },
        trial
          ? (trial.expired
              ? 'TalkerBox STT · пробный период истёк'
              : 'TalkerBox STT · пробный период: ' + Math.ceil(trial.days_left) + ' дн.')
          : 'TalkerBox STT · v1.0.0'),
          tab === 'link'
            ? h('button', {
            type: 'button',
            className: 'talker-tb-btn',
            disabled: !(job && job.result && job.result.media),
            title: job && job.result && job.result.media
              ? 'Сохранить звук в MP3'
              : 'Доступно после распознавания по ссылке',
            onClick: () => {
              if (!(job && job.result && job.result.media)) return
              fetch('http://127.0.0.1:' + PORT + '/transcribe/save-media', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: job.result.media, name: job.result.media_name, mp3: true }),
              }).then(response => response.json())
                .then(data => {
                  if (data && data.ok) notify(actions, 'info', 'сохранено: ' + data.saved)
                  else if (data && data.cancelled) return
                  else notify(actions, 'error', 'не сохранено: ' + ((data && data.error) || ''))
                })
                .catch(() => {})
            },
            style: { height: 26, padding: '0 10px', borderRadius: 7, fontSize: 11.5,
              border: '1px solid ' + (job && job.result && job.result.media ? '#2e8b75' : '#dcdcd8'),
              background: job && job.result && job.result.media ? '#2e8b75' : '#eef0ec',
              color: job && job.result && job.result.media ? '#fff' : '#9aa3ad',
              cursor: job && job.result && job.result.media ? 'pointer' : 'default' },
          }, 'Сохранить звук в MP3')
            : null)
      )

      const panelNode = createPortal ? createPortal(panel, document.body) : panel
      return h('span', { style: { display: 'inline-flex', alignItems: 'center',
                                  marginLeft: -1, marginRight: -1 } }, button, panelNode)
    }

    /** Переводчик RU→EN: окно с русским текстом и готовым английским переводом. */
    function TranslatorButton(props) {
      const draft = typeof props.useInput === 'function'
        ? props.useInput(state => state.draft)
        : ''
      const [open, setOpen] = React.useState(false)
      const [ru, setRu] = React.useState('')
      const [en, setEn] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')
      const [pos, setPos] = React.useState({ left: 40, bottom: 90 })
      const boxRef = React.useRef(null)
      const btnRef = React.useRef(null)

      // окно ставим над композером: по горизонтали — у кнопки, по вертикали — от поля ввода
      const placePanel = () => {
        try {
          const rect = btnRef.current && btnRef.current.getBoundingClientRect
            ? btnRef.current.getBoundingClientRect()
            : null
          const width = 460
          const gap = 8
          let left = rect ? rect.left - 40 : 40
          left = Math.max(12, Math.min(left, (window.innerWidth || 1200) - width - 12))
          // низ окна ставим над ВЕРХОМ текстового поля композера, чтобы не закрывать текст
          let editorTop = 0
          try {
            let best = null
            document.querySelectorAll('[contenteditable="true"], textarea').forEach(el => {
              if (!el || el.offsetParent === null) return
              if (el.closest && el.closest('[data-tv-translator]')) return
              const r = el.getBoundingClientRect()
              if (!r || r.height < 20) return
              if (!best || r.top > best) best = r.top
            })
            if (best) editorTop = best
          } catch {}
          const anchorTop = editorTop || (rect ? rect.top : 0)
          const bottom = anchorTop > 40 ? (window.innerHeight - anchorTop + gap) : (rect ? window.innerHeight - rect.top + 10 : 90)
          setPos({ left, bottom })
        } catch {
          setPos({ left: 40, bottom: 90 })
        }
      }

      // текст из поля ввода: сначала состояние черновика, потом сам редактор
      const readComposer = () => {
        try {
          let best = ''
          document.querySelectorAll('[contenteditable="true"], textarea').forEach(el => {
            if (!el || el.offsetParent === null) return
            const value = String(el.innerText != null ? el.innerText : (el.value || '')).trim()
            if (value.length > best.length) best = value
          })
          return best
        } catch {
          return ''
        }
      }

      const composerText = () => {
        const fromDraft = (draft || '').trim()
        return fromDraft || readComposer()
      }

      const openPanel = () => {
        placePanel()
        const text = composerText()
        setRu(text)
        setEn('')
        setNote('')
        setOpen(true)
        if (text) doTranslate(text)
      }

      const clearBoth = () => {
        setRu('')
        setEn('')
        setNote('Поля очищены')
      }

      const doTranslate = (incoming) => {
        const text = String(incoming != null ? incoming : (ru || '')).trim()
        if (!text) { setNote('Впиши или надиктуй русский текст'); return }
        setBusy(true)
        setNote('Перевожу…')
        fetch('http://127.0.0.1:' + PORT + '/translate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        })
          .then(r => r.json())
          .then(data => {
            if (data && data.ok) {
              setEn(data.en || '')
              setNote('Готово за ' + (data.seconds != null ? data.seconds : '?') + ' с')
            } else {
              setNote('Ошибка: ' + ((data && data.error) || 'неизвестно'))
            }
          })
          .catch(e => setNote('Сервис не отвечает: ' + e.message))
          .finally(() => setBusy(false))
      }

      const copyEn = () => {
        if (!en) { setNote('Сначала переведи текст'); return }
        try {
          navigator.clipboard.writeText(en)
          setNote('Перевод скопирован в буфер')
        } catch {
          setNote('Не удалось скопировать')
        }
      }

      const btnStyle = {
        height: 26, padding: '0 10px', borderRadius: 7, fontSize: 11.5,
        border: '1px solid #dcdcd8', background: '#eef0ec', cursor: 'pointer',
      }

      const panel = open ? h('div', {
        ref: boxRef,
        'data-tv-translator': '1',
        style: {
          position: 'fixed', left: pos.left, bottom: pos.bottom,
          width: 460, maxHeight: '60vh', overflow: 'auto', zIndex: 9999,
          background: '#f6f7f4', border: '1px solid #c9cdc6', borderRadius: 12,
          boxShadow: '0 12px 40px rgba(0,0,0,.25)', padding: 14,
          fontFamily: 'Segoe UI, sans-serif',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
          h('span', { style: { fontWeight: 600, fontSize: 13 } }, 'Перевод RU → EN'),
          h('span', { style: { flex: 1 } }),
          h('button', {
            style: { ...btnStyle, border: '1px solid #d0d0cc' },
            onClick: () => setOpen(false),
          }, '✕'),
        ),
        h('div', { style: { fontSize: 11, color: '#666', marginBottom: 4 } }, 'Русский текст'),
        h('textarea', {
          value: ru,
          onChange: e => setRu(e.target.value),
          placeholder: 'Впиши или надиктуй текст на русском',
          style: {
            width: '100%', height: 92, boxSizing: 'border-box', padding: 8,
            fontSize: 12.5, fontFamily: 'inherit', border: '1px solid #c9cdc6',
            borderRadius: 8, resize: 'vertical', background: '#fff', color: '#111',
          },
        }),
        h('div', { style: { display: 'flex', gap: 8, margin: '8px 0' } },
          h('button', { style: { ...btnStyle, background: '#2e8b75', color: '#fff', border: '1px solid #2e8b75', opacity: busy ? 0.6 : 1 }, onClick: () => doTranslate(), disabled: busy }, busy ? 'Перевожу…' : 'Перевести'),
          h('button', { style: btnStyle, onClick: copyEn }, 'Копировать в буфер'),
          h('button', { style: btnStyle, onClick: clearBoth }, 'Очистить оба поля'),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: 11, color: '#777', alignSelf: 'center' } }, note),
        ),
        h('div', { style: { fontSize: 11, color: '#666', marginBottom: 4 } }, 'English'),
        h('textarea', {
          value: en,
          readOnly: true,
          placeholder: 'Здесь появится перевод',
          style: {
            width: '100%', height: 92, boxSizing: 'border-box', padding: 8,
            fontSize: 12.5, fontFamily: 'inherit', border: '1px solid #c9cdc6',
            borderRadius: 8, resize: 'vertical', background: '#fff', color: '#111',
          },
        }),
      ) : null

      const icon = h('svg', {
        width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none',
      },
        // белая сетка обрезается по кругу
        h('defs', null,
          h('clipPath', { id: 'tv-globe-clip' },
            h('circle', { cx: 12, cy: 12, r: 8 }),
          ),
        ),
        // тёмный шар (чуть меньше диаметром)
        h('circle', { cx: 12, cy: 12, r: 8, fill: 'currentColor' }),
        // сетка: параллели и меридианы белым
        h('g', { clipPath: 'url(#tv-globe-clip)', stroke: '#fff', strokeWidth: 1.1,
                 transform: 'translate(12 12) scale(0.9) translate(-12 -12)' },
          // две параллели (было три — убрали среднюю для читаемости)
          h('line', { x1: 2, y1: 9.2, x2: 22, y2: 9.2 }),
          h('line', { x1: 2, y1: 14.8, x2: 22, y2: 14.8 }),
          // меридианы
          h('line', { x1: 12, y1: 2, x2: 12, y2: 22 }),
          h('ellipse', { cx: 12, cy: 12, rx: 4.6, ry: 9.4 }),
          h('ellipse', { cx: 12, cy: 12, rx: 8.2, ry: 9.4 }),
        ),
      )

      const button = h('button', {
        type: 'button',
        ref: btnRef,
        title: 'Перевод текущего текста на английский язык',
        onClick: () => (open ? setOpen(false) : openPanel()),
        style: {
          height: 28, width: 30, padding: 0, borderRadius: 8,
          border: '1px solid ' + (open ? '#2e8b75' : 'transparent'),
          background: open ? '#dff3ec' : 'transparent',
          color: open ? '#2e8b75' : '#5b6470', cursor: 'pointer',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        },
      }, icon)

      const panelNode = createPortal ? createPortal(panel, document.body) : panel
      return h('span', { style: { display: 'inline-flex', alignItems: 'center',
                                  marginLeft: -1, marginRight: -1 } }, button, panelNode)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          { name: 'conversation.input.right', id: 'talker-voice-mic', order: 5 },
          MicButton,
        ))
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          { name: 'conversation.input.right', id: 'talker-voice-transcribe', order: 4.5 },
          TranscribeButton,
        ))
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          { name: 'conversation.input.right', id: 'talker-voice-translator', order: 5.5 },
          TranslatorButton,
        ))
      },
    }
  },
})
