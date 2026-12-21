const toValidNonNegativeNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export function buildSubscriptionUsageValuation({
  value,
  unitPrice,
  quantity,
  source,
  capturedAt = new Date(),
}) {
  const parsedQuantity = toValidNonNegativeNumber(quantity);
  const parsedValue = toValidNonNegativeNumber(value);
  const parsedUnitPrice = toValidNonNegativeNumber(unitPrice);

  if (
    parsedQuantity === null ||
    parsedQuantity <= 0 ||
    (parsedValue === null && parsedUnitPrice === null)
  ) {
    return null;
  }

  const valuePaise =
    parsedValue !== null
      ? Math.round(parsedValue * 100)
      : Math.round(parsedUnitPrice * parsedQuantity * 100);
  const unitPriceSnapshot =
    parsedUnitPrice !== null
      ? parsedUnitPrice
      : valuePaise / 100 / parsedQuantity;

  return {
    valuePaise,
    unitPriceSnapshot,
    valuationSource: source,
    valuationCapturedAt: capturedAt,
  };
}
