import { describe, expect, it } from "vitest";
import {
  getInviteCodesEmail,
  getMagicLinkEmail,
  getUsageThresholdEmail,
  wrapEmail,
} from "../src/email/templates";

describe("Email Templates", () => {
  describe("getUsageThresholdEmail", () => {
    const data = {
      meter: "llm_tokens_month",
      used: 800,
      limit: 1000,
      percent: 80,
      period: "2026-09",
      resetsAt: "2026-10-01T00:00:00.000Z",
    };

    it("promises a refusal only where refusals actually happen", () => {
      const binding = getUsageThresholdEmail({ ...data, enforcing: true });

      expect(binding.text).toContain("stop\npassing until it refills");
      expect(binding.html).toContain("stop passing until it refills");
    });

    it("says nothing is refused while the account is only being measured", () => {
      // The mode this copy was written in and did not describe: billing
      // configured, ENTITLEMENTS_ENFORCE off, nothing refused by anything.
      const observing = getUsageThresholdEmail({ ...data, enforcing: false });

      expect(observing.text).toContain("Nothing is refused");
      expect(observing.text).not.toContain("stop\npassing until it refills");
      expect(observing.html).not.toContain("stop passing until it refills");
      // Still names both remedies: the mail is a heads-up either way.
      expect(observing.text).toContain("raise your plan limits");
      expect(observing.text).toContain("provider:");
    });
  });

  describe("getMagicLinkEmail", () => {
    it("should generate magic link email with all required fields", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/auth/verify?token=abc123",
        email: "user@example.com",
      });

      expect(result.subject).toBe("Sign in to Stratum");
      expect(result.text).toContain("https://example.com/auth/verify?token=abc123");
      expect(result.html).toContain("https://example.com/auth/verify?token=abc123");
      expect(result.html).toContain("user@example.com");
      expect(result.html).toContain("<!DOCTYPE html>");
      expect(result.html).toContain("Sign in to Stratum");
    });

    it("should include plain text fallback", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=test",
        email: "test@example.com",
      });

      expect(result.text).toContain("Click the link below to sign in to Stratum");
      expect(result.text).toContain("https://example.com/verify?token=test");
      expect(result.text).toContain("15 minutes");
    });

    it("should escape HTML in magic link to prevent XSS", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com?token=<script>alert('xss')</script>",
        email: "user@example.com",
      });

      // Should not contain unescaped script tags
      expect(result.html).not.toContain("<script>alert('xss')</script>");
      // Should contain escaped version
      expect(result.html).toContain("&lt;script&gt;alert(&#039;xss&#039;)&lt;/script&gt;");
    });

    it("should escape HTML in email address", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "<script>alert('email')</script>@example.com",
      });

      expect(result.html).not.toContain("<script>alert('email')</script>");
      expect(result.html).toContain("&lt;script&gt;alert(&#039;email&#039;)&lt;/script&gt;");
    });

    it("should handle special characters in magic link", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc&foo=bar<baz>",
        email: "user@example.com",
      });

      expect(result.html).toContain("&lt;baz&gt;");
      expect(result.html).toContain("&amp;foo");
    });

    it("should reject javascript: URLs and use fallback", () => {
      const result = getMagicLinkEmail({
        magicLink: "javascript:alert('xss')",
        email: "user@example.com",
      });

      // Should not contain javascript: protocol
      expect(result.html).not.toContain('href="javascript:');
      // Should use fallback "#" URL
      expect(result.html).toContain('href="#');
    });

    it("should reject data: URLs and use fallback", () => {
      const result = getMagicLinkEmail({
        magicLink: "data:text/html,<script>alert('xss')</script>",
        email: "user@example.com",
      });

      // Should not contain data: protocol
      expect(result.html).not.toContain('href="data:');
      // Should use fallback "#" URL
      expect(result.html).toContain('href="#');
    });

    it("should accept http: and https: URLs", () => {
      const httpsResult = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });
      expect(httpsResult.html).toContain('href="https://example.com/verify?token=abc"');

      const httpResult = getMagicLinkEmail({
        magicLink: "http://example.com/verify?token=abc",
        email: "user@example.com",
      });
      expect(httpResult.html).toContain('href="http://example.com/verify?token=abc"');
    });

    it("should include security warning section", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });

      expect(result.html).toContain("Didn't request this?");
      expect(result.html).toContain("safely ignore this email");
    });

    it("should include dark mode support", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });

      expect(result.html).toContain("prefers-color-scheme: dark");
    });

    it("should include mobile responsive styles", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });

      expect(result.html).toContain("@media screen and (max-width: 600px)");
    });

    it("should include preview text for email clients", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });

      expect(result.html).toContain("Preview text");
      expect(result.html).toContain('style="display: none; max-height: 0; overflow: hidden;"');
    });

    it("should include both button and fallback link", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });

      // Button
      expect(result.html).toContain("Sign in to Stratum");
      expect(result.html).toContain('class="button"');

      // Fallback link
      expect(result.html).toContain("copy and paste this link");
    });

    it("should include recipient email in footer", () => {
      const result = getMagicLinkEmail({
        magicLink: "https://example.com/verify?token=abc",
        email: "user@example.com",
      });

      expect(result.html).toContain("Sent to user@example.com");
    });
  });

  describe("wrapEmail", () => {
    it("should wrap content with Stratum branding", () => {
      const result = wrapEmail({
        title: "Test Email",
        body: "Test content",
      });

      expect(result).toContain("<!DOCTYPE html>");
      expect(result).toContain("<title>Test Email</title>");
      expect(result).toContain("Test content");
      expect(result).toContain("stratum");
      expect(result).toContain("Your code management platform");
    });

    it("should include dark mode support", () => {
      const result = wrapEmail({
        title: "Test",
        body: "<p>Test</p>",
      });

      expect(result).toContain("prefers-color-scheme: dark");
    });

    it("should include mobile responsive styles", () => {
      const result = wrapEmail({
        title: "Test",
        body: "<p>Test</p>",
      });

      expect(result).toContain("@media screen and (max-width: 600px)");
    });

    it("should include bgcolor attribute for older email clients", () => {
      const result = wrapEmail({
        title: "Test",
        body: "<p>Test</p>",
      });

      expect(result).toContain('bgcolor="#0f0f0f"');
    });

    it("should escape HTML in title to prevent XSS", () => {
      const result = wrapEmail({
        title: "</title><script>alert(1)</script>",
        body: "<p>Test</p>",
      });

      // Should not contain unescaped script tag
      expect(result).not.toContain("</title><script>alert(1)</script>");
      // Should contain escaped version
      expect(result).toContain("&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(result).toContain(
        "<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>",
      );
    });

    it("should NOT escape HTML in body (callers must provide safe HTML)", () => {
      const result = wrapEmail({
        title: "Test",
        body: "<p>Safe HTML content</p>",
      });

      // Body should remain as raw HTML (not escaped)
      expect(result).toContain("<p>Safe HTML content</p>");
      expect(result).not.toContain("&lt;p&gt;Safe HTML content&lt;/p&gt;");
    });

    it("should escape HTML in title but not body", () => {
      const result = wrapEmail({
        title: "Test & Demo <Preview>",
        body: "<p>Test & Demo</p>",
      });

      // Title should be escaped
      expect(result).toContain("Test &amp; Demo &lt;Preview&gt;");
      // Body should NOT be escaped
      expect(result).toContain("<p>Test & Demo</p>");
      expect(result).not.toContain("&lt;p&gt;Test &amp; Demo&lt;/p&gt;");
    });
  });
});

describe("getInviteCodesEmail", () => {
  const quickStart = "https://docs.usestratum.dev/guides/quick-start/";

  it("links the quick start in both bodies, before the invite codes", () => {
    const { text, html } = getInviteCodesEmail({ email: "a@example.com", codes: ["ABC123"] });
    expect(text).toContain(quickStart);
    expect(html).toContain(`href="${quickStart}"`);
    expect(text.indexOf(quickStart)).toBeLessThan(text.indexOf("ABC123"));
    expect(html.indexOf(quickStart)).toBeLessThan(html.indexOf("ABC123"));
  });

  it("still lists the codes and share links", () => {
    const { text, html } = getInviteCodesEmail({
      email: "a@example.com",
      codes: ["ABC123"],
      shareBaseUrl: "https://usestratum.dev/",
    });
    expect(text).toContain("ABC123");
    expect(text).toContain("https://usestratum.dev/?ref=ABC123");
    expect(html).toContain("ABC123");
    expect(html).toContain("https://usestratum.dev/?ref=CODE");
  });
});
