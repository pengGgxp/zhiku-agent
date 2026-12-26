export function BrandMark({ size = 37 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="11 12 42 42" fill="currentColor" aria-hidden="true">
      <path d="M15 17L29 22V48L15 43ZM35 22L49 17V33L35 38ZM35 43L49 38V44L35 49Z" />
    </svg>
  );
}
