'use client';

import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export const DEFAULT_PAGE_SIZE = 15;
export const DEFAULT_PAGE_SIZE_OPTIONS = [10, 15, 25, 50];

export interface UsePaginationOptions {
  defaultPageSize?: number;
  pageSizeOptions?: number[];
  /** Changing this value resets the current page back to 1 (e.g., search query or active filter). */
  resetKey?: string | number | boolean;
}

export interface TablePaginationProps {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  pageSizeOptions: number[];
  onPageChange: (nextPage: number) => void;
  onPageSizeChange: (nextPageSize: number) => void;
  /** Optional label for the items (defaults to "registros"). */
  itemLabel?: string;
}

export interface PaginationResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  setPage: (nextPage: number) => void;
  setPageSize: (nextPageSize: number) => void;
  props: TablePaginationProps;
}

export function usePagination<T>(
  allItems: readonly T[],
  options: UsePaginationOptions = {},
): PaginationResult<T> {
  const defaultPageSize = options.defaultPageSize ?? DEFAULT_PAGE_SIZE;
  const pageSizeOptions = options.pageSizeOptions ?? DEFAULT_PAGE_SIZE_OPTIONS;
  const resetKey = options.resetKey;

  const [page, setPageState] = useState(1);
  const [pageSize, setPageSizeState] = useState(defaultPageSize);

  useEffect(() => {
    setPageState(1);
  }, [resetKey]);

  const totalItems = allItems.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);

  const items = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return allItems.slice(start, start + pageSize);
  }, [allItems, safePage, pageSize]);

  function setPage(next: number) {
    setPageState(Math.min(Math.max(1, next), totalPages));
  }

  function setPageSize(nextSize: number) {
    setPageSizeState(nextSize);
    setPageState(1);
  }

  return {
    items,
    page: safePage,
    pageSize,
    totalItems,
    totalPages,
    setPage,
    setPageSize,
    props: {
      page: safePage,
      pageSize,
      totalItems,
      totalPages,
      pageSizeOptions,
      onPageChange: setPage,
      onPageSizeChange: setPageSize,
    },
  };
}

function buildPageRange(current: number, total: number): Array<number | 'ellipsis'> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const pages: Array<number | 'ellipsis'> = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);

  if (left > 2) pages.push('ellipsis');
  for (let p = left; p <= right; p++) {
    pages.push(p);
  }
  if (right < total - 1) pages.push('ellipsis');
  pages.push(total);
  return pages;
}

export function TablePagination({
  page,
  pageSize,
  totalItems,
  totalPages,
  pageSizeOptions,
  onPageChange,
  onPageSizeChange,
  itemLabel = 'registros',
}: TablePaginationProps) {
  const minOption = Math.min(...pageSizeOptions);
  if (totalItems === 0 || (totalPages <= 1 && totalItems <= minOption)) {
    return null;
  }

  const start = (page - 1) * pageSize + 1;
  const end = Math.min(totalItems, page * pageSize);
  const pageRange = buildPageRange(page, totalPages);

  return (
    <div className="h-pagination" role="navigation" aria-label="Paginación de tabla">
      <div className="h-pagination-info">
        <span>
          Mostrando <strong>{start}–{end}</strong> de <strong>{totalItems}</strong> {itemLabel}
        </span>
        <label className="h-pagination-size">
          <span>Filas:</span>
          <select
            aria-label="Filas por página"
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value))}
          >
            {pageSizeOptions.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
      </div>

      {totalPages > 1 && (
        <div className="h-pagination-controls">
          <button
            type="button"
            className="h-pagination-btn"
            disabled={page <= 1}
            onClick={() => onPageChange(page - 1)}
            aria-label="Página anterior"
          >
            <ChevronLeft size={14} /> Anterior
          </button>

          <div className="h-pagination-pages">
            {pageRange.map((entry, idx) =>
              entry === 'ellipsis' ? (
                <span key={`e-${idx}`} className="h-pagination-ellipsis" aria-hidden="true">
                  …
                </span>
              ) : (
                <button
                  key={entry}
                  type="button"
                  className={`h-pagination-page ${entry === page ? 'h-pagination-page-active' : ''}`}
                  aria-current={entry === page ? 'page' : undefined}
                  onClick={() => onPageChange(entry)}
                >
                  {entry}
                </button>
              ),
            )}
          </div>

          <button
            type="button"
            className="h-pagination-btn"
            disabled={page >= totalPages}
            onClick={() => onPageChange(page + 1)}
            aria-label="Página siguiente"
          >
            Siguiente <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
