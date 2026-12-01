import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { autocompletion, type CompletionContext } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { bracketMatching, StreamLanguage } from '@codemirror/language';
import { EditorSelection, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, lineNumbers } from '@codemirror/view';
import { useCompleteProof, useSuggestProof, useTidyLatex } from '@workspace/api-client-react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import {
  ArrowDownToLine, BookOpen, Check, ChevronDown, Code2, FilePlus2, Lightbulb,
  LoaderCircle, Maximize2, MessageCircle, PencilLine, Sparkles, X,
} from 'lucide-react';

const queryClient = new QueryClient();
type HelpLevel = 'hint' | 'step' | 'skeleton' | 'sketch';
type Suggestion = { latex: string; note?: string; id: number; level: HelpLevel };
type Draft = { title: string; source: string };
type SelectionSpan = { from: number; to: number; text: string };
type WorkspaceArea = 'editor' | 'reading' | 'copilot';

const exampleSource = String.raw`\documentclass{article}
\usepackage{amsmath, amssymb}
\begin{document}

\section*{A continuous function on a compact interval is bounded}

\textit{Claim.} Let $f:[a,b]\to\mathbb{R}$ be continuous. Then $f$ is bounded on $[a,b]$.

\textit{Proof.} Suppose, for contradiction, that $f$ is unbounded. For every $n\in\mathbb{N}$ choose $x_n\in[a,b]$ such that
\[
  |f(x_n)| > n.
\]
Since $[a,b]$ is compact, the sequence $(x_n)$ has a convergent subsequence $(x_{n_k})$ with limit $x\in[a,b]$.

By continuity of $f$ at $x$, we have
\[
  \lim_{k\to\infty} f(x_{n_k}) = f(x),
\]
so the sequence $(f(x_{n_k}))$ is bounded. But $|f(x_{n_k})|>n_k$ and $n_k\to\infty$, a contradiction.

Therefore $f$ is bounded on $[a,b]$. \qed

% TODO: Add a brief sentence explaining where compactness enters the argument.
% TODO: Consider whether the same proof works for an arbitrary compact metric space.

\end{document}`;

const initialDraft: Draft = { title: 'Boundedness on compact intervals', source: exampleSource };
const levels: { id: HelpLevel; label: string; description: string }[] = [
  { id: 'hint', label: 'Hint', description: 'A nudge, not a solution' },
  { id: 'step', label: 'Next step', description: 'One next step' },
  { id: 'skeleton', label: 'Skeleton', description: 'A proof outline' },
  { id: 'sketch', label: 'Full sketch', description: 'A complete proof sketch' },
];
const notation = [
  { label: '\\mathbb{R}', detail: 'real numbers' }, { label: '\\mathbb{N}', detail: 'natural numbers' },
  { label: '\\forall', detail: 'for all' }, { label: '\\exists', detail: 'there exists' },
  { label: '\\in', detail: 'element of' }, { label: '\\subseteq', detail: 'subset or equal' },
  { label: '\\Rightarrow', detail: 'implies' }, { label: '\\iff', detail: 'if and only if' },
  { label: '\\lim_{n\\to\\infty}', detail: 'limit' }, { label: '\\epsilon', detail: 'epsilon' },
  { label: '\\delta', detail: 'delta' }, { label: '\\overline{A}', detail: 'closure' },
  { label: '\\sup', detail: 'supremum' }, { label: '\\therefore', detail: 'therefore' },
];

const setInlineCompletion = StateEffect.define<string>();

class InlineCompletionWidget extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(other: InlineCompletionWidget) { return other.text === this.text; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-inline-completion';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = this.text;
    return span;
  }
  ignoreEvent() { return true; }
}

const inlineCompletionField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = transaction.docChanged || transaction.selectionSet ? Decoration.none : decorations;
    for (const effect of transaction.effects) {
      if (effect.is(setInlineCompletion)) {
        const selection = transaction.state.selection.main;
        next = effect.value && selection.empty
          ? Decoration.set([Decoration.widget({ widget: new InlineCompletionWidget(effect.value), side: 1 }).range(selection.head)])
          : Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});
type DecorationSet = ReturnType<typeof Decoration.set>;

const latexLanguage = StreamLanguage.define({
  startState: () => ({}),
  token(stream) {
    if (stream.match(/%.*$/)) return 'comment';
    if (stream.match(/\\[A-Za-z]+(?:\*)?|\\./)) return 'keyword';
    if (stream.match(/\$\$?|\[|\]/)) return 'special';
    if (stream.match(/[{}]/)) return 'bracket';
    if (stream.match(/\d+(?:\.\d+)?/)) return 'number';
    stream.next();
    return null;
  },
});

function htmlEscape(text: string) {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);
}

function renderPreview(source: string) {
  const body = source.replace(/\\documentclass(?:\[[^\]]*\])?\{[^}]*\}/g, '')
    .replace(/\\usepackage(?:\[[^\]]*\])?\{[^}]*\}/g, '')
    .replace(/\\begin\{document\}|\\end\{document\}/g, '')
    .replace(/\\section\*?\{([^}]*)\}/g, '\n\n$1\n\n')
    .replace(/\\textit\{([^}]*)\}/g, '$1')
    .replace(/\\qed\b/g, '□')
    .replace(/%[^\n]*/g, '')
    .trim();
  const tokens = body.split(/(\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$|\\\([\s\S]*?\\\)|\$[^$\n]+\$)/g);
  return tokens.map((token) => {
    if (!token) return '';
    const display = token.startsWith('\\[') || token.startsWith('$$');
    const inline = token.startsWith('\\(') || token.startsWith('$');
    if (display || inline) {
      const math = token.startsWith('$') && !token.startsWith('$$') ? token.slice(1, -1) : token.slice(2, -2);
      try {
        return katex.renderToString(math, { displayMode: display, throwOnError: false, strict: 'ignore', trust: false });
      } catch (error) {
        return `<span class="preview-error" title="${htmlEscape(String(error))}">${htmlEscape(token)}</span>`;
      }
    }
    return htmlEscape(token).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br/>');
  }).join('');
}

function Editor({ value, onChange, viewRef, onSelection, onContextChange, onUserTyped, completion, onAccept, onDismiss, disabled }: {
  value: string; onChange: (next: string) => void; viewRef: MutableRefObject<EditorView | null>;
  onSelection: (selection: SelectionSpan) => void;
  onContextChange: (source: string, cursor: number, hasSelection: boolean) => void;
  onUserTyped: (source: string, cursor: number) => void;
  completion: string; onAccept: () => void; onDismiss: () => void; disabled?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ onChange, onSelection, onContextChange, onUserTyped, completion, onAccept, onDismiss });
  callbacks.current = { onChange, onSelection, onContextChange, onUserTyped, completion, onAccept, onDismiss };

  useEffect(() => {
    if (!hostRef.current) return;
    const completionSource = (context: CompletionContext) => {
      const word = context.matchBefore(/\\[A-Za-z]*/);
      if (!word || word.from === word.to) return null;
      const options = notation.filter((entry) => entry.label.toLowerCase().startsWith(word.text.toLowerCase()));
      if (!options.length) return null;
      return { from: word.from, options: options.map((entry) => ({ label: entry.label, detail: entry.detail, type: 'keyword' })) };
    };
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(), history(), bracketMatching(), latexLanguage, inlineCompletionField,
        autocompletion({ override: [completionSource], activateOnTyping: true }),
        keymap.of([
          { key: 'Tab', run: () => { if (!callbacks.current.completion) return false; callbacks.current.onAccept(); return true; } },
          { key: 'Escape', run: () => { if (!callbacks.current.completion) return false; callbacks.current.onDismiss(); return true; } },
          ...defaultKeymap, ...historyKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          const source = update.state.doc.toString();
          if (update.docChanged) callbacks.current.onChange(source);
          if (update.selectionSet || update.docChanged) {
            const selection = update.state.selection.main;
            callbacks.current.onSelection({ from: selection.from, to: selection.to, text: update.state.sliceDoc(selection.from, selection.to) });
            callbacks.current.onContextChange(source, selection.head, !selection.empty);
          }
          if (update.docChanged && update.transactions.some((transaction) => transaction.annotation(Transaction.userEvent)?.startsWith('input.type'))) {
            const selection = update.state.selection.main;
            if (selection.empty) callbacks.current.onUserTyped(source, selection.head);
          }
        }),
        EditorView.editable.of(!disabled),
        EditorView.theme({ '&': { height: '100%' }, '.cm-content': { padding: '24px 18px 60px 8px' }, '.cm-line': { padding: '0 4px' } }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => { view.destroy(); viewRef.current = null; };
  // editor is deliberately created once; external updates are dispatched separately
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setInlineCompletion.of(completion) });
  }, [completion, viewRef]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: EditorSelection.cursor(0) });
  }, [value, viewRef]);

  return <div ref={hostRef} className="h-full editor-surface" data-testid="editor-latex-source" />;
}

function ProofPad() {
  const [draft, setDraft] = useState<Draft>(() => {
    try {
      const saved = localStorage.getItem('proofpad-draft-v1');
      return saved ? JSON.parse(saved) as Draft : initialDraft;
    } catch { return initialDraft; }
  });
  const [level, setLevel] = useState<HelpLevel>('hint');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [activeSelection, setActiveSelection] = useState<SelectionSpan>({ from: 0, to: 0, text: '' });
  const selectionAtAsk = useRef<SelectionSpan>({ from: 0, to: 0, text: '' });
  const editorView = useRef<EditorView | null>(null);
  const [previewSource, setPreviewSource] = useState(draft.source);
  const [tidyDiff, setTidyDiff] = useState<{ cleaned: string; note?: string } | null>(null);
  const [toast, setToast] = useState('');
  const [area, setArea] = useState<WorkspaceArea>('editor');
  const [savedAt, setSavedAt] = useState('Saved locally');
  const suggestionMutation = useSuggestProof();
  const tidyMutation = useTidyLatex();

  useEffect(() => {
    const timer = window.setTimeout(() => setPreviewSource(draft.source), 300);
    return () => window.clearTimeout(timer);
  }, [draft.source]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem('proofpad-draft-v1', JSON.stringify(draft));
        setSavedAt('Saved locally · ' + new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date()));
      } catch { setSavedAt('Local save unavailable'); }
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [draft]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const previewHtml = useMemo(() => renderPreview(previewSource), [previewSource]);
  const currentLevel = levels.find((item) => item.id === level)!;
  const switchArea = (next: WorkspaceArea) => {
    setArea(next);
    if (next === 'editor') requestAnimationFrame(() => editorView.current?.requestMeasure());
  };

  const ask = useCallback(() => {
    if (!draft.source.trim() || suggestionMutation.isPending) return;
    selectionAtAsk.current = activeSelection;
    suggestionMutation.mutate(
      { data: { source: draft.source, ...(activeSelection.text ? { selection: activeSelection.text } : {}), level } },
      {
        onSuccess: (result) => setSuggestions((current) => [{ ...result, id: Date.now(), level }, ...current]),
        onError: () => setToast('Copilot unavailable — your draft is safe.'),
      },
    );
  }, [activeSelection, draft.source, level, suggestionMutation]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        ask();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [ask]);

  const insertSuggestion = (suggestion: Suggestion, replace: boolean) => {
    const view = editorView.current;
    if (!view) return;
    const selection = selectionAtAsk.current;
    const from = replace && selection.text ? selection.from : activeSelection.to;
    const to = replace && selection.text ? selection.to : activeSelection.to;
    view.dispatch({ changes: { from, to, insert: suggestion.latex }, selection: EditorSelection.cursor(from + suggestion.latex.length), scrollIntoView: true });
    view.focus();
  };

  const doTidy = () => tidyMutation.mutate({ data: { source: draft.source } }, {
    onSuccess: (result) => { setTidyDiff({ cleaned: result.cleanedSource, note: result.note }); switchArea('editor'); },
    onError: () => setToast('Copilot unavailable — your draft is safe.'),
  });

  const acceptTidy = () => {
    if (!tidyDiff) return;
    const view = editorView.current;
    if (view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: tidyDiff.cleaned } });
    setDraft((old) => ({ ...old, source: tidyDiff.cleaned }));
    setTidyDiff(null);
  };

  const newProof = () => {
    if (!window.confirm('Start a new proof? This will replace the draft saved in this browser.')) return;
    const blank = { title: 'Untitled proof', source: String.raw`\begin{proof}

\end{proof}` };
    setDraft(blank);
    setSuggestions([]);
    setTidyDiff(null);
    setActiveSelection({ from: 0, to: 0, text: '' });
    switchArea('editor');
    setTimeout(() => editorView.current?.focus(), 0);
  };

  const exportTex = () => {
    const blob = new Blob([draft.source], { type: 'application/x-tex;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${draft.title.trim().replace(/[^a-z0-9-_]+/gi, '-').replace(/^-|-$/g, '') || 'proof'}.tex`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const sidebar = <aside className="copilot-pane" data-testid="panel-copilot">
    <div className="copilot-header">
      <div className="flex items-center gap-2">
        <span className="icon-seal"><Sparkles size={16} /></span>
        <div><div className="text-[14px] font-semibold tracking-[-.02em]">Proof partner</div><div className="text-[11px] text-[#8d918c]">Calibrated to your lead</div></div>
      </div>
    </div>
    <div className="copilot-content">
       <div className="level-title"><span>How much help?</span><span className="level-count">{String(levels.findIndex((item) => item.id === level) + 1).padStart(2, '0')} / 04</span></div>
      <div className="level-control" role="group" aria-label="Help level" data-testid="control-help-level">
        {levels.map((item, index) => <button key={item.id} className={`level-button ${level === item.id ? 'level-active' : ''}`} onClick={() => setLevel(item.id)} title={item.description} aria-pressed={level === item.id} data-testid={`button-level-${item.id}`}>
          <span className="level-dot">{index + 1}</span><span>{item.label}</span>
        </button>)}
      </div>
      <div className="level-caption" data-testid="text-help-level-description">{currentLevel.description}{level === 'sketch' && <span className="ml-1 text-[#b47b37]">· chosen explicitly</span>}</div>
      <div className="ask-card">
        <div className="ask-label">What are you working through?</div>
        <div className="ask-context-preview">I’m looking at your current proof and the selected passage.</div>
        <button className="ask-button" onClick={ask} disabled={suggestionMutation.isPending || !draft.source.trim()} data-testid="button-ask-copilot">
          {suggestionMutation.isPending ? <LoaderCircle size={15} className="animate-spin" /> : <Lightbulb size={15} />}
          <span>{suggestionMutation.isPending ? 'Thinking carefully…' : 'Ask copilot'}</span>
          {!suggestionMutation.isPending && <kbd>⌘ ↵</kbd>}
        </button>
        <div className="ask-footnote">Your words stay yours. Nothing is inserted automatically.</div>
      </div>
      <div className="feed-heading">
        <div><span className="feed-title">Working notes</span><span className="feed-count">{suggestions.length.toString().padStart(2, '0')}</span></div>
        <span className="feed-state"><i /> {suggestionMutation.isPending ? 'Thinking' : 'Ready'}</span>
      </div>
      {!suggestions.length && !suggestionMutation.isPending ? <div className="empty-feed" data-testid="empty-suggestions">
        <div className="empty-mark"><span></span><span></span><span></span></div>
        <p>Ideas land here first.</p><span>Each suggestion waits for your hand before it enters the proof.</span>
      </div> : null}
      {suggestionMutation.isPending && <div className="suggestion-skeleton" data-testid="loading-suggestion"><div/><div/><div/></div>}
      <div className="suggestion-list">
        {suggestions.map((suggestion) => <article className="suggestion-card" key={suggestion.id} data-testid={`card-suggestion-${suggestion.id}`}>
          <div className="suggestion-meta"><span className="possible-tag"><span>◇</span> Possible next step</span><button className="dismiss-button" onClick={() => setSuggestions((all) => all.filter((item) => item.id !== suggestion.id))} aria-label="Dismiss suggestion" data-testid={`button-dismiss-${suggestion.id}`}><X size={15}/></button></div>
          {suggestion.note && <p className="suggestion-note">{suggestion.note}</p>}
          <pre className="suggestion-code" data-testid={`text-suggestion-latex-${suggestion.id}`}>{suggestion.latex}</pre>
          <div className="suggestion-caveat">Unverified. Check the reasoning before using.</div>
          <div className="suggestion-actions">
            <button onClick={() => insertSuggestion(suggestion, false)} data-testid={`button-insert-${suggestion.id}`}><ArrowDownToLine size={13}/> Insert</button>
            <button onClick={() => insertSuggestion(suggestion, true)} disabled={!selectionAtAsk.current.text} title={selectionAtAsk.current.text ? 'Replace selection from when you asked' : 'Select text before asking'} data-testid={`button-replace-${suggestion.id}`}>Replace selection</button>
          </div>
        </article>)}
      </div>
    </div>
    <div className="copilot-footer"><span className="footmark">∴</span><span>ProofPad offers possibilities, not verification.</span></div>
  </aside>;

  return <main className="proofpad-shell grain min-h-[100dvh] text-[#29323a]">
    <header className="topbar">
      <div className="brand-block">
        <div className="brand-symbol"><span>∴</span></div>
        <div className="brand-name">proof<span>pad</span><small>WORKSPACE</small></div>
        <div className="top-divider"/>
        <div className="document-title-wrap"><input value={draft.title} onChange={(event) => setDraft((old) => ({ ...old, title: event.target.value }))} aria-label="Proof title" data-testid="input-proof-title" /></div>
      </div>
      <div className="top-actions">
        <button className="top-button export-button" onClick={exportTex} data-testid="button-export-tex"><ArrowDownToLine size={15}/><span>Export .tex</span></button>
        <button className="new-button" onClick={newProof} data-testid="button-new-proof"><FilePlus2 size={15}/><span>New proof</span></button>
      </div>
    </header>
    <nav className="workspace-nav" aria-label="Workspace areas" role="tablist" data-testid="nav-workspace">
      <button role="tab" aria-selected={area === 'editor'} aria-controls="area-editor" className={area === 'editor' ? 'area-tab active' : 'area-tab'} onClick={() => switchArea('editor')} data-testid="tab-editor"><Code2 size={15}/> Editor</button>
      <button role="tab" aria-selected={area === 'reading'} aria-controls="area-reading" className={area === 'reading' ? 'area-tab active' : 'area-tab'} onClick={() => switchArea('reading')} data-testid="tab-reading"><BookOpen size={15}/> Preview</button>
      <button role="tab" aria-selected={area === 'copilot'} aria-controls="area-copilot" className={area === 'copilot' ? 'area-tab active' : 'area-tab'} onClick={() => switchArea('copilot')} data-testid="tab-copilot"><MessageCircle size={15}/> Copilot{suggestions.length > 0 && <span className="tab-count">{suggestions.length}</span>}</button>
      <span className="nav-spacer"/>
      <span className="nav-save" aria-live="polite" aria-label={savedAt} title={savedAt} data-testid="status-save-state"><i/>{savedAt}</span>
      <button className="nav-tidy" onClick={doTidy} disabled={tidyMutation.isPending} data-testid="button-tidy-latex-nav">{tidyMutation.isPending ? <LoaderCircle size={14} className="animate-spin"/> : <PencilLine size={14}/>}<span>{tidyMutation.isPending ? 'Tidying' : 'Tidy LaTeX'}</span></button>
    </nav>
    <div className="workspace">
      <section id="area-editor" role="tabpanel" aria-label="Editor" hidden={area !== 'editor'} className={`writing-column ${area === 'editor' ? 'area-visible' : ''}`} data-testid="panel-writing">
        <div className="editor-toolbar">
          <div className="pane-label"><span className="pane-icon"><Code2 size={14}/></span><span>Source</span><span className="file-chip">proof.tex</span></div>
          <div className="toolbar-right"><span className="language-status"><i/> LaTeX</span><span className="toolbar-divider"/><button className="quiet-action" onClick={() => editorView.current?.focus()} data-testid="button-focus-editor">Edit source <ChevronDown size={13}/></button></div>
        </div>
        {tidyDiff && <div className="tidy-banner" data-testid="panel-tidy-diff">
          <div className="tidy-heading"><div><span className="tidy-symbol"><PencilLine size={14}/></span><span className="tidy-title">A cleaner pass is ready</span></div><span className="tidy-review">Review before replacing</span></div>
          {tidyDiff.note && <p className="tidy-note">{tidyDiff.note}</p>}
          <div className="diff-grid"><div><div className="diff-label">CURRENT</div><pre>{draft.source}</pre></div><div><div className="diff-label">PROPOSED</div><pre>{tidyDiff.cleaned}</pre></div></div>
          <div className="tidy-actions"><button onClick={() => setTidyDiff(null)} className="reject-tidy" data-testid="button-reject-tidy"><X size={14}/> Keep mine</button><button onClick={acceptTidy} className="accept-tidy" data-testid="button-accept-tidy"><Check size={14}/> Accept cleanup</button></div>
        </div>}
        <div className={`editor-body ${tidyDiff ? 'editor-body-diff' : ''}`}>
          <Editor value={draft.source} onChange={(source) => setDraft((old) => ({ ...old, source }))} viewRef={editorView} onSelection={setActiveSelection}/>
        </div>
        <footer className="editor-status"><span className="status-left"><span className="status-dot"/> Editing locally <span className="status-sep">/</span> autosave on</span><span>{draft.source.length.toLocaleString()} chars <span className="status-sep">·</span> UTF-8</span></footer>
      </section>
      <section id="area-reading" role="tabpanel" aria-label="Reading view" hidden={area !== 'reading'} className={`preview-column ${area === 'reading' ? 'area-visible' : ''}`} data-testid="panel-preview">
        <div className="preview-toolbar"><div className="pane-label"><span className="preview-glyph">∑</span><span>Reading view</span><span className="live-chip"><i/> LIVE</span></div><div className="toolbar-right"><span className="preview-caption">Rendered from source</span><span className="toolbar-divider"/><Maximize2 size={14} className="muted-icon"/></div></div>
        <div className="paper-area">
          <div className="paper-sheet" data-testid="preview-rendered-document">
            <div className="paper-kicker"><span>REAL ANALYSIS</span><span>THEOREM 01</span></div>
            <div className="math-preview preview-copy" dangerouslySetInnerHTML={{ __html: `<p>${previewHtml}</p>` }} />
            <div className="paper-end"><span/><span>END OF PROOF</span><span/></div>
          </div>
          <div className="paper-note"><span className="note-mark">i</span><span>Rendered preview may differ from your final TeX engine.</span></div>
        </div>
        <footer className="preview-status"><span><span className="status-dot"/> Preview up to date</span><span>KaTeX · local render</span></footer>
      </section>
      <section id="area-copilot" role="tabpanel" aria-label="Copilot" hidden={area !== 'copilot'} className={`copilot-area ${area === 'copilot' ? 'area-visible' : ''}`} data-testid="panel-copilot-area">{sidebar}</section>
    </div>
    {toast && <div className="error-toast" role="status" data-testid="toast-api-error"><span className="toast-mark">!</span>{toast}<button onClick={() => setToast('')} aria-label="Dismiss notification" data-testid="button-dismiss-toast"><X size={14}/></button></div>}
  </main>;
}

function App() {
  return <QueryClientProvider client={queryClient}><ProofPad /></QueryClientProvider>;
}

export default App;
