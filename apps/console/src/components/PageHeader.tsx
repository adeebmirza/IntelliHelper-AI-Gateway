import { TypographyH2, TypographyMuted } from "../ui-kit/components/ui/typography";

export function PageHeader({ title, description }: { title: string; description: string }) {
  return (
    <header className="flex max-w-3xl flex-col gap-2">
      <TypographyH2 className="border-0 pb-0 text-2xl">{title}</TypographyH2>
      <TypographyMuted className="mt-0 text-sm leading-6">{description}</TypographyMuted>
    </header>
  );
}
