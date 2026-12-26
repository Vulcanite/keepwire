export const RECOVERY_STEPS = [
  { text: "Put the newest backup in place on a server with KeepWire installed:", command: "keepwire restore --from latest" },
  {
    text: "Or read a backup on your own computer, without a server:",
    command: "keepwire export --from <file> --format csv --out vault.csv",
  },
];

export const KIT_WARNING =
  "If you lose this Secret Key and every signed-in device, your data is gone. Nobody can recover it, including whoever runs the server.";

export const KIT_NOTE =
  "You need the master password and the Secret Key to unlock or export. An exported file is not encrypted, so delete it after use.";

export const kitText = (address: string, secretKey: string) => `KeepWire emergency kit

Vault address:    ${address}
Secret Key:       ${secretKey}
Master password:  ______________________________ (write it by hand)

${KIT_WARNING}

Recovery
${RECOVERY_STEPS.map((s, i) => `${i + 1}. ${s.text}\n   ${s.command}`).join("\n")}
${KIT_NOTE}
`;

export function downloadText(name: string, text: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
