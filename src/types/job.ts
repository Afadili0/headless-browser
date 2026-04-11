import { z } from "zod";

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const dateString = z.string().regex(dateRe, "must be YYYY-MM-DD");

/** One room: `children` holds child ages; its length is the number of children. */
export const RoomOccupancySchema = z.object({
  adults: z.number().int().min(1).max(30),
  children: z.array(z.number().int().min(0).max(17)),
  occupancy_index: z.number().int().min(1).optional(),
});

export type RoomOccupancy = z.infer<typeof RoomOccupancySchema>;

export const SearchJobSchema = z
  .object({
    hotelName: z.string().min(1, "hotelName is required"),
    /** API may send `checkin` / `checkout` (lowercase) or `checkIn` / `checkOut`. */
    checkin: dateString.optional(),
    checkout: dateString.optional(),
    checkIn: dateString.optional(),
    checkOut: dateString.optional(),
    /** One entry per room; length equals number of rooms. */
    occupancies: z.array(RoomOccupancySchema).min(1, "at least one room"),
  })
  .refine(
    (d) =>
      Boolean((d.checkIn ?? d.checkin)?.length && (d.checkOut ?? d.checkout)?.length),
    {
      message: "checkin and checkout dates are required (or checkIn / checkOut)",
      path: ["checkin"],
    },
  )
  .transform((d) => ({
    hotelName: d.hotelName,
    checkIn: (d.checkIn ?? d.checkin)!,
    checkOut: (d.checkOut ?? d.checkout)!,
    occupancies: d.occupancies,
  }));

export type SearchJob = z.infer<typeof SearchJobSchema>;

/**
 * Booking.com’s main search form uses totals: rooms count, adults, children + ages.
 * We sum adults across rooms and flatten child ages in occupancy order.
 */
export function aggregateOccupancies(job: SearchJob): {
  rooms: number;
  adults: number;
  children: number;
  childAges: number[];
} {
  const rooms = job.occupancies.length;
  const adults = job.occupancies.reduce((sum, o) => sum + o.adults, 0);
  const childAges = job.occupancies.flatMap((o) => o.children);
  return {
    rooms,
    adults,
    children: childAges.length,
    childAges,
  };
}

export interface SearchResult {
  html: string;
  screenshotPath: string;
}

export interface JobMeta {
  jobId: string;
  attempt: number;
  startedAt: number;
}
