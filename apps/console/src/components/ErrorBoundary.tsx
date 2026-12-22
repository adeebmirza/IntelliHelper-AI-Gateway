import { Component, type ReactNode } from "react";

import { TEXT } from "../constants";
import { Button } from "../ui-kit/components/ui/button";
import { TypographyH1, TypographyP } from "../ui-kit/components/ui/typography";

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <main
          className="mx-auto flex min-h-svh max-w-lg flex-col justify-center gap-4 p-6"
          role="alert"
        >
          <TypographyH1 className="text-3xl">{TEXT.errorBoundary.title}</TypographyH1>
          <TypographyP>{TEXT.errorBoundary.description}</TypographyP>
          <Button type="button" variant="primary" className="w-fit" onClick={() => window.location.reload()}>
            {TEXT.errorBoundary.reload}
          </Button>
        </main>
      );
    }
    return this.props.children;
  }
}
