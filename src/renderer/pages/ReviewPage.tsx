import React from 'react';
import { AgentTaskPage } from './AgentTaskPage';

interface ReviewPageProps {
  initialTab?: string;
}

export function ReviewPage({ initialTab }: ReviewPageProps = {}) {
  return (
    <div>
      <h1 className="page-title">工作回顾</h1>
      <p className="page-subtitle">看看今天做了什么，找到可以改进的地方</p>
      <div className="review-content">
        <AgentTaskPage />
      </div>
    </div>
  );
}
