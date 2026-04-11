/**
 * CSS selectors for the target travel site (booking.com).
 * Centralised here so swapping sites only requires updating this file.
 */
export const SELECTORS = {
  /** Booking.com “Where are you going?” — accepts hotel name, city, or region. */
  hotelSearchInput: 'input[name="ss"]',
  datePickerCheckIn: 'button[data-testid="date-display-field-start"]',
  datePickerCheckOut: 'button[data-testid="date-display-field-end"]',
  calendarDay: (date: string) =>
    `td[data-date="${date}"] span, span[data-date="${date}"]`,
  occupancyButton: 'button[data-testid="occupancy-config"]',
  /** Popover / modal that opens after clicking occupancy (varies by A/B test). */
  occupancyPopup:
    '[data-testid="occupancy-popup"], [data-testid="occupancy-config-popup"], [role="dialog"]',
  adultsIncrease: 'button[aria-label="Increase number of Adults"]',
  adultsDecrease: 'button[aria-label="Decrease number of Adults"]',
  childrenIncrease: 'button[aria-label="Increase number of Children"]',
  searchButton: 'button[type="submit"]',
  /** Date-picker popover on search results / index (close before HTML snapshot). */
  calendarPopover: '[data-testid="searchbox-datepicker-calendar"]',
  /** One search-result row (use with filter hasText hotel name). */
  propertyCard: '[data-testid="property-card"]',
  /** Primary CTA on a result card; often `target="_blank"` — remove for same-tab automation. */
  availabilityCta: 'a[data-testid="availability-cta-btn"]',
  resultsContainer:
    'div[data-testid="property-card"], div[data-component="arp-properties-list"]',
  occupancyDone: "button.e98c0ad4a4",
  autocompleteFirstItem: 'li[data-i="0"], ul[role="listbox"] li:first-child',
  /** Child age `<select>` nodes (Booking adds one per child). */
  childAgeSelect:
    '[data-testid="kids-ages"] select[name="age"], [data-testid="kids-ages-select"] select, select[id^="group_children_age"], select[name*="children_age"], select[id*="children"][id*="age"]',
} as const;
