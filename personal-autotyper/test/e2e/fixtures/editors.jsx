// Six popular editors on one page, so the e2e tests can type into each through the real extension.
// Build with: npm run build:editors (writes fixtures/editors.bundle.js, which is not committed).
// window.getters.<name>() returns each editor's own idea of its text.
import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createEditor as createLexical, $getRoot } from 'lexical';
import { registerRichText } from '@lexical/rich-text';
import { createEditor as createSlateEditor } from 'slate';
import { Slate, Editable, withReact } from 'slate-react';
import { withHistory } from 'slate-history';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { schema } from 'prosemirror-schema-basic';
import { keymap } from 'prosemirror-keymap';
import { baseKeymap } from 'prosemirror-commands';
import Quill from 'quill';
import { Editor as DraftEditor, EditorState as DraftState } from 'draft-js';

window.getters = {};
// Lexical
{
  const el = document.getElementById('lexical');
  const editor = createLexical({ namespace: 'probe', onError: (e) => console.error(e) });
  editor.setRootElement(el);
  registerRichText(editor);
  window.getters.lexical = () => editor.getEditorState().read(() => $getRoot().getTextContent());
}
// Slate
{
  function SlateApp() {
    const editor = useMemo(() => withHistory(withReact(createSlateEditor())), []);
    const [value, setValue] = useState([{ type: 'paragraph', children: [{ text: '' }] }]);
    window.getters.slate = () => editor.children.map((n) => n.children.map((c) => c.text).join('')).join('\n');
    return <Slate editor={editor} initialValue={value} onChange={setValue}><Editable id="slate-editable" style={{ minHeight: 40, border: '1px solid #ccc' }} /></Slate>;
  }
  createRoot(document.getElementById('slate')).render(<SlateApp />);
}
// ProseMirror
{
  const view = new EditorView(document.getElementById('pm'), { state: EditorState.create({ schema, plugins: [keymap(baseKeymap)] }) });
  window.getters.pm = () => view.state.doc.textBetween(0, view.state.doc.content.size, '\n');
}
// Quill
{
  const q = new Quill('#quill', {});
  window.getters.quill = () => q.getText().replace(/\n$/, '');
}
// Draft
{
  let current = DraftState.createEmpty();
  function DraftApp() {
    const [st, setSt] = useState(DraftState.createEmpty());
    current = st;
    window.getters.draft = () => current.getCurrentContent().getPlainText('\n');
    return <div style={{ border: '1px solid #ccc', minHeight: 40 }}><DraftEditor editorState={st} onChange={(s) => { current = s; setSt(s); }} /></div>;
  }
  createRoot(document.getElementById('draft')).render(<DraftApp />);
}
// React controlled textarea
{
  function RT() {
    const [v, setV] = useState('');
    window.getters.reactta = () => v;
    return <textarea id="reactta-el" value={v} onChange={(e) => setV(e.target.value)} />;
  }
  createRoot(document.getElementById('reactta')).render(<RT />);
}
