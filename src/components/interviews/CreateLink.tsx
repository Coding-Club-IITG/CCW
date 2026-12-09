"use client";
import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { ProjectModuleName } from "@/lib/constants";
import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import Modal from "@/components/shared/Modal";
import { message, send } from "./useCalendar";
import styles from "./Interviews.module.scss";

export default function CreateLink({
  scopes,
}: {
  scopes: readonly ProjectModuleName[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Button
        variant="primary"
        disabled={!scopes.length}
        onClick={() => {
          setError("");
          setOpen(true);
        }}
      >
        <Plus size={16} />
        Create a link
      </Button>
      {open && (
        <Modal
          title="Create a link"
          maxWidth={460}
          onClose={() => setOpen(false)}
          closeDisabled={busy}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              setBusy(true);
              try {
                const { id } = await send<{ id: string }>(
                  "/api/admin/interviews",
                  { title: form.get("title"), scope: form.get("scope") },
                );
                router.push("/admin/interviews/" + id);
              } catch (error) {
                setError(message(error));
                setBusy(false);
              }
            }}
          >
            <div className={styles.formStack}>
              <label>
                Link title
                <input name="title" required maxLength={160} />
              </label>
              <label>
                Scope
                <select name="scope" required>
                  {scopes.map((scope) => (
                    <option key={scope}>{scope}</option>
                  ))}
                </select>
              </label>
            </div>
            {error && <InlineNotice tone="error">{error}</InlineNotice>}
            <div className={styles.actions}>
              <Button type="submit" variant="primary" disabled={busy}>
                Create link
              </Button>
              <Button disabled={busy} onClick={() => setOpen(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
