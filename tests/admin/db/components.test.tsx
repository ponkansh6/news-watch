// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "../../lib/test-utils";
import { useRouter, useSearchParams } from "next/navigation";
import DataTable from "@/app/admin/db/[table]/components/DataTable";
import Pagination from "@/app/admin/db/[table]/components/Pagination";
import RowDetail from "@/app/admin/db/[table]/components/RowDetail";

vi.mock("next/navigation", () => ({
  useRouter: vi.fn(),
  useSearchParams: vi.fn(),
}));

describe("database viewer components", () => {
  const push = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams("filter=active") as never);
  });

  it("paginates while preserving query parameters and disables boundary controls", () => {
    const { container } = render(<Pagination total={30} page={1} limit={10} table="articles" />);
    expect(container.textContent).toContain("Showing 1 to 10 of 30 results");
    expect(screen.getByRole("button", { name: "Previous" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(push).toHaveBeenCalledWith("/admin/db/articles?filter=active&page=2");
  });

  it("renders rows, toggles hidden columns, sorts and opens details", () => {
    render(
      <DataTable
        table="articles"
        rows={[{ id: 7, title: "Headline", secret: "full", embedding: "e".repeat(170) }]}
        columns={[
          { key: "id", label: "ID", sortable: true },
          { key: "title", label: "Title", sortable: true },
          { key: "secret", label: "Secret", sortable: false, hidden: true },
        ]}
        total={11}
        page={1}
        limit={10}
      />,
    );
    expect(screen.getByText("Headline")).toBeTruthy();
    expect(screen.queryByText("Secret")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show Extra Columns" }));
    expect(screen.getByText("Secret")).toBeTruthy();

    fireEvent.click(screen.getByText("Title"));
    expect(push).toHaveBeenCalledWith("/admin/db/articles?filter=active&page=1&sort=title&dir=asc");
    fireEvent.click(screen.getByText("Headline"));
    expect(screen.getByText("# 7")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(screen.queryByText("# 7")).toBeNull();
  });

  it("shows empty state and row detail values including expandable embeddings", () => {
    const onClose = vi.fn();
    const longEmbedding = "x".repeat(170);
    render(
      <RowDetail row={{ id: 1, nullable: null, embedding: longEmbedding }} onClose={onClose} />,
    );
    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.getByText("x".repeat(150) + "...")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show full embedding" }));
    expect(screen.getByText(longEmbedding)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse embedding" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("renders the empty table message", () => {
    render(
      <DataTable
        table="favorites"
        rows={[]}
        columns={[{ key: "id", label: "ID", sortable: true }]}
        total={0}
        page={1}
        limit={50}
      />,
    );
    expect(screen.getByText("No records found in this table.")).toBeTruthy();
  });
});
