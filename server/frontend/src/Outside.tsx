import { Wire } from "@keepwire/shared/ui";
import type { ReactNode } from "react";

/** The frame of every screen shown while the vault is closed. */
export const Outside = ({ children, broad }: { children?: ReactNode; broad?: boolean }) => (
  <div className="outside">
    <Wire />
    <main className={broad ? "sheet broad" : "sheet"} aria-busy={children ? undefined : true}>
      {children}
    </main>
  </div>
);
