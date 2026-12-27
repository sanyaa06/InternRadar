import { useEffect, useRef, type ReactNode } from 'react';

export function PanelDialog({ titleId, onDismiss, children }: {
  titleId: string;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={dialogRef} className="panel-dialog" aria-labelledby={titleId} onCancel={(event) => {
      event.preventDefault();
      onDismiss();
    }}>
      {children}
    </dialog>
  );
}
