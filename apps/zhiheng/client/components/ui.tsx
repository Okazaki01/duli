import { BookOpen } from "lucide-react";
import React from "react";
export const Heading = ({
  title,
  description,
  action: extra,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  action?: React.ReactNode;
}) => (
  <div className="page-heading">
    <div>
      <h1>{title}</h1>
      <p>{description}</p>
    </div>
    {extra}
  </div>
);
export const Empty = ({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: React.ReactNode;
}) => (
  <div className="empty">
    <BookOpen size={30} />
    <h3>{title}</h3>
    <p>{description}</p>
    {children}
  </div>
);
