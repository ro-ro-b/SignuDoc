/** The fixed fictional quote shown on screen and printed in the downloadable PDF. */
export const sampleQuote = {
  sender: "Wattle Studio",
  recipient: "Banksia Goods",
  reference: "QS-1048",
  title: "Service quote",
  items: [
    {
      label: "Brand identity concepts",
      amount: "A$950",
      alteredAmount: "A$1,550",
    },
    { label: "Artwork handover", amount: "A$300", alteredAmount: "A$300" },
  ],
  total: "A$1,250",
  alteredTotal: "A$1,850",
} as const;
