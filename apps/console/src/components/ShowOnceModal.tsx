export function ShowOnceModal({ token, onClose }: { token: string; onClose: () => void }) {
  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="show-once-title">
        <h2 id="show-once-title">Copy this key now</h2>
        <p>This is the only time the key is shown. It cannot be shown again.</p>
        <code className="token">{token}</code>
        <button type="button" autoFocus onClick={onClose}>
          I have copied it
        </button>
      </div>
    </div>
  );
}
