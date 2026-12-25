import type { ComponentProps } from "react";
import { ChoiceMenu } from "../../components/ui/choice-menu";

export function StudioMenu(props: Omit<ComponentProps<typeof ChoiceMenu>, "triggerClass" | "returnFocus">) {
  return <ChoiceMenu {...props} triggerClass="studio-trigger"
    returnFocus={trigger => trigger.closest("fieldset")?.querySelector("textarea") ?? null} />;
}
