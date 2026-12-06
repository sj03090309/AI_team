import { useCallback, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { pickFiles, toUploads, type PreparedImage } from './attachModel';
import { prepareImage } from './imagePrep';

/** True when a drag carries files (not text dragged out of the page). */
function carriesFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

/**
 * The pictures of one box (M59) — the new-task card and the follow-up box use
 * the same one. Pasting (⌘V), dropping and picking all land in `add`; each
 * picture is shrunk in the browser before it is kept.
 */
export function useImageAttachments({ disabled = false }: { disabled?: boolean } = {}) {
  const [images, setImages] = useState<PreparedImage[]>([]);
  const [busy, setBusy] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // What is already kept or being prepared, so two quick pastes can't pass the limit together.
  const claimed = useRef(0);

  const add = useCallback(
    async (files: readonly File[]) => {
      if (disabled || files.length === 0) return;
      const { take, message: note } = pickFiles(files, claimed.current);
      setMessage(note);
      if (take.length === 0) return;
      claimed.current += take.length;
      setBusy((n) => n + take.length);
      const notes: string[] = note ? [note] : [];
      for (const file of take) {
        const result = await prepareImage(file);
        setBusy((n) => n - 1);
        if (result.ok) {
          setImages((list) => [...list, result.image]);
        } else {
          claimed.current -= 1;
          notes.push(result.message);
        }
      }
      setMessage(notes.length > 0 ? notes.join(' ') : null);
    },
    [disabled],
  );

  const kept = useRef(images);
  kept.current = images;
  const remove = useCallback((id: string) => {
    if (kept.current.some((img) => img.id === id)) claimed.current -= 1;
    setImages((list) => list.filter((img) => img.id !== id));
    setMessage(null);
  }, []);

  const clear = useCallback(() => {
    setImages([]);
    claimed.current = 0;
    setMessage(null);
  }, []);

  /** For a text box: a pasted picture is attached; pasted text is left to the box. */
  const onPaste = useCallback(
    (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length === 0) return;
      e.preventDefault();
      void add(files);
    },
    [add],
  );

  /** Spread on the element files can be dropped on. */
  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if (disabled || !carriesFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!dragging) setDragging(true);
    },
    onDragLeave: (e: DragEvent) => {
      // Leaving for a child is not leaving.
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      setDragging(false);
      void add(Array.from(e.dataTransfer.files));
    },
  };

  return {
    images,
    /** How many are still being shrunk — sending waits for them. */
    preparing: busy > 0,
    message,
    dragging,
    add,
    remove,
    clear,
    onPaste,
    dropProps,
    uploads: toUploads(images),
  };
}

export type ImageAttachmentsState = ReturnType<typeof useImageAttachments>;
