import { describe, expect, it } from "vitest";
import { hashIpAddress } from "@/lib/rate-limit";

describe("The address a limit is counted against", () => {
  it("counts a whole IPv6 /64 as one connection", () => {
    // One customer holds every address in it, so a new address must not mean a new allowance.
    const home = hashIpAddress("2001:db8:1:2::1");
    expect(hashIpAddress("2001:db8:1:2:ffff:abcd:0:9")).toBe(home);
    expect(hashIpAddress("2001:0DB8:0001:0002:0:0:0:1")).toBe(home);
    expect(hashIpAddress("2001:db8:1:3::1")).not.toBe(home);
  });

  it("keeps IPv4 addresses apart, however they are written", () => {
    expect(hashIpAddress("203.0.113.1")).not.toBe(hashIpAddress("203.0.113.2"));
    expect(hashIpAddress("::ffff:203.0.113.1")).not.toBe(hashIpAddress("::ffff:203.0.113.2"));
  });
});
