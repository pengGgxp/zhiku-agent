"use client";

import { useId, useState } from "react";
import { useAuth } from "../auth/session";
import { FilePreview, InlineFileImage } from "../resources/resource-preview";

export function GeneratedImagePreview({ id, name, version }: { id: string; name: string; version?: number }) {
  const { session } = useAuth();
  const [opened, setOpened] = useState(false);
  const trigger = useId(), scope = session.user.id;
  const file = { type: "resource" as const, id, name, version };
  return <div data-generated-preview={trigger}>
    <InlineFileImage file={file} scope={scope} onOpen={() => setOpened(true)} />
    {opened && <FilePreview file={file} scope={scope} onClose={() => setOpened(false)} restoreFocusSelector={`[data-generated-preview="${trigger}"] button`} />}
  </div>;
}
